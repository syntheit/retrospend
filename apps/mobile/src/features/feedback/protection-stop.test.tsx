import type { ProtectionStop } from "@retrospend/api-contract";
import {
	act,
	find,
	flush,
	mount,
	press,
	type,
	words,
	world,
} from "../../../test/harness";
import { FeedbackSheet } from "./FeedbackSheet";

// What a person sees of a stopped turn-on before they send it, and what goes.
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);
jest.mock("@/ui/SwitchRow", () => {
	const { Pressable } = require("react-native");
	return {
		SwitchRow: (p: { label: string; onChange: (on: boolean) => void }) => (
			<Pressable
				accessibilityLabel={p.label}
				onPress={() => p.onChange(true)}
			/>
		),
	};
});
jest.mock("@/auth/server-connection", () => ({
	useServerBaseUrl: () => "https://example.test",
}));
jest.mock("./screenshot", () => ({}));
let mockStop: ProtectionStop | null;
jest.mock("./runtime", () => ({
	appFacts: () => ({}),
	getErrorLog: () => ({
		recent: async () => [],
		lastStop: async () => mockStop,
	}),
}));

const STOP: ProtectionStop = {
	flow: "on",
	code: "figures_differ",
	names: ["expenses.list", "budget.year"],
	occurredAt: "2026-12-26T10:00:00.000Z",
};
const LINE = "on figures_differ expenses.list budget.year";
const submit = jest.fn(async (_body: object) => ({ id: "f1" }));

async function opened(withDiagnostics: boolean) {
	world.api = {
		platform: { serverInfo: async () => ({ version: "1" }) },
		feedback: { submit },
	} as never;
	const tree = await mount(
		<FeedbackSheet captured={null} onClose={() => {}} screen="/" visible />,
	);
	await flush();
	if (withDiagnostics)
		await act(async () => press(tree, "Include diagnostics"));
	return tree;
}
const send = async (tree: Awaited<ReturnType<typeof opened>>) => {
	type(tree, "Message", "it stopped");
	await act(async () => press(tree, "Send"));
	await flush();
	return submit.mock.calls.at(-1)?.[0];
};

beforeEach(() => {
	submit.mockClear();
	mockStop = STOP;
});

it("lists every name before it is sent, and sends just that", async () => {
	const tree = await opened(true);
	expect(
		find(tree, (p) => p.title === "Advanced protection")[0]?.props.sub,
	).toBe(LINE);
	// All of what goes, the time as well.
	expect(words(tree)).toMatch(/Dec 2[567], 2026/);
	expect(await send(tree)).toMatchObject({ diagnostics: { protection: STOP } });
});

it("shows and sends nothing of it without diagnostics", async () => {
	const tree = await opened(false);
	expect(words(tree)).not.toContain("figures_differ");
	expect(await send(tree)).not.toHaveProperty("diagnostics");
});

it("has no line when nothing stopped", async () => {
	mockStop = null;
	const tree = await opened(true);
	expect(words(tree)).not.toContain("Advanced protection");
	expect(await send(tree)).toMatchObject({ diagnostics: {} });
});
