import type { Issue } from "@retrospend/device-server";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { act, flush, mount, world } from "../../../test/harness";
import { SyncIssues } from "./SyncIssues";

jest.mock("./parked", () => ({
	useParkedEntries: () => ({ entries: [] }),
}));
jest.mock("./changeWords", () => ({ useChangeWords: () => ({}) }));
jest.mock("@/features/write/useFigureLabel", () => ({
	useFigureLabel: () => () => ({}),
}));
jest.mock("@/lib/money", () => ({
	useFormatMoney: () => ({ format: () => "" }),
}));

const action = { route: ["expenses", "create"], input: { title: "Coffee" } };
const issues = [
	{ id: "a", kind: "refused", action, error: {} },
	{ id: "b", kind: "overwritten", action, clashes: [] },
	{ id: "c", kind: "unreadable" },
	{ id: "d", kind: "altered" },
	{ id: "e", kind: "older" },
	{ id: "f", kind: "forked" },
	{ id: "g", kind: "missing" },
] as unknown as Issue[];

const retry = jest.fn(async () => ({ ok: false, reason: "offline" }) as const);
const discard = jest.fn(async () => undefined);
const lifecycle = {
	issues: async () => issues,
	retry,
	discard,
	subscribe: () => () => undefined,
} as unknown as ProtectionLifecycle;

it("says each kind in words, with Retry only where it can help", async () => {
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<SyncIssues />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	for (const words of [
		"The newer data refused this change.",
		"Two phones changed this, and the later change stayed.",
		"This phone can't read this record.",
		"This record was changed outside your devices.",
		"The server sent an older version of this record.",
		"The server has a different copy of this record.",
		"The server no longer has this record.",
	])
		expect(json).toContain(words);
	const named = (label: string) =>
		tree.root.findAll(
			(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
		);
	// The refused change can be tried again; the clash is only news.
	expect(named("Try again, Coffee").length).toBeGreaterThan(0);
	expect(named("Discard, Coffee").length).toBeGreaterThan(0);
	await act(async () =>
		(
			named("Try again, Coffee")[0] as unknown as {
				props: { onPress: () => void };
			}
		).props.onPress(),
	);
	expect(retry).toHaveBeenCalledWith("a");
	expect(retry).toHaveBeenCalledTimes(1);
	expect(world.toast.show).toHaveBeenCalled();
});
