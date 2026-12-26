import { accountScope } from "@/data/scope";
import { protectionState } from "@/protection/state";
import { act, flush, renderHook, world } from "../../../../test/harness";
import { useDataExport } from "./useDataExport";

// The wealth CSV of a protected account is made on the phone and is readable:
// asked about first, saying so when records may be missing.
let mockPartial = false;
const mockLifecycle = {
	isPartial: async () => mockPartial,
	subscribe: () => () => undefined,
};
jest.mock("@/protection/lifecycle-context", () => ({
	useLifecycle: () => mockLifecycle,
}));
jest.mock("@/auth/server-connection", () => ({
	useServerConnection: () => ({
		connection: { status: "connected", baseUrl: "https://example.test" },
	}),
	useServerBaseUrl: () => "https://example.test",
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("expo-file-system", () => require("../../../../test/fileSystem"));
const mockShare = jest.fn();
jest.mock("expo-sharing", () => ({
	isAvailableAsync: async () => true,
	shareAsync: (uri: string) =>
		mockShare(
			uri,
			new (require("../../../../test/fileSystem").File)(uri).textSync(),
		),
}));

beforeEach(async () => {
	mockAlert.mockReset();
	mockShare.mockReset();
	mockPartial = true;
	world.api = {
		accounts: { export: jest.fn(async () => ({ csv: "a,b" })) },
	} as never;
	await protectionState.learn(accountScope("https://example.test", "me1"), {
		protection: "ON",
	});
});

async function start() {
	const { result } = await renderHook(useDataExport);
	let done: Promise<boolean> | undefined;
	await act(async () => {
		done = result.current.run("wealth");
	});
	await flush();
	const [title, body, buttons] = mockAlert.mock.calls[0] as [
		string,
		string,
		{ text: string; onPress: () => void }[],
	];
	const press = async (text: string) => {
		await act(async () => buttons.find((b) => b.text === text)?.onPress());
		await flush();
		return done;
	};
	return { title, body, press };
}

it("asks before the wealth CSV of a protected account, and Cancel makes none", async () => {
	const { title, body, press } = await start();
	expect([title, body]).toEqual([
		"Export a readable copy?",
		"It may be missing records, and anyone who has the file can read it.",
	]);
	expect(await press("Cancel")).toBe(true);
	expect(world.api?.accounts.export).not.toHaveBeenCalled();
	expect(mockShare).not.toHaveBeenCalled();
});

it("shares it after Export", async () => {
	const { press } = await start();
	await press("Export");
	expect(mockShare).toHaveBeenCalledWith(
		expect.stringContaining("wealth-"),
		"a,b",
	);
});
