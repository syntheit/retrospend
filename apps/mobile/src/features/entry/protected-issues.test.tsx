import type { Issue } from "@retrospend/device-server";
import { loadMessages, SUPPORTED_LOCALES } from "@/lib/i18n";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { act, flush, mount, world } from "../../../test/harness";
import { ISSUE_ACTIONS, type IssueKind } from "./issueKinds";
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
	{ id: "h", kind: "withheld" },
	{ id: "i", kind: "dropped" },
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
		"The server is holding back a record, or sent an old copy of one.",
		"The server lost an upload it said it saved, but this phone still has it.",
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

it("has words for every kind, in every language and none said twice", () => {
	const kinds = Object.keys(ISSUE_ACTIONS) as IssueKind[];
	expect(issues.map((i) => i.kind).sort()).toEqual([...kinds].sort());
	const english = loadMessages("en").protection.issues;
	for (const locale of SUPPORTED_LOCALES) {
		// The file itself: loadMessages would fill a gap with English.
		const { issues: words } = require(
			`@retrospend/i18n/messages/${locale}/protection.json`,
		) as {
			issues: Record<string, string>;
		};
		const said = [...kinds, "held"];
		expect(new Set(said.map((k) => words[k] || k)).size).toBe(said.length);
		for (const kind of said as IssueKind[]) {
			expect([locale, kind, typeof words[kind]]).toEqual([
				locale,
				kind,
				"string",
			]);
			if (locale !== "en") expect(words[kind]).not.toBe(english[kind]);
		}
	}
});

it("says a link nobody can vouch for was not confirmed, not that something refused it", async () => {
	const lost = {
		id: "l",
		kind: "refused",
		action: { ...action, input: { expense: { id: "e", categoryId: "c" } } },
		error: { code: "answer_expired", status: 409 },
	};
	const only = { ...lifecycle, issues: async () => [lost] } as never;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={only}>
			<SyncIssues />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain(
		"We couldn't confirm that your category or envelope was saved.",
	);
	expect(json).not.toContain("The newer data refused this change.");
});

it("says of a held change that it waits for an earlier one", async () => {
	const held = { id: "w", kind: "refused", action, error: { code: "held" } };
	const tree = await mount(
		<ProtectionLifecycleContext.Provider
			value={{ ...lifecycle, issues: async () => [held] } as never}
		>
			<SyncIssues />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain("This change waits for an earlier one.");
	expect(json).not.toContain("The newer data refused this change.");
});

it.each([
	["withheld", ["Try again, A record"], "retry"],
	["dropped", ["Dismiss, An upload"], "discard"],
	["overwritten", ["Discard, Coffee"], "discard"],
	["missing", ["Discard, A record", "Try again, A record"], "retry"],
] as const)("offers for %s only what helps", async (kind, want, calls) => {
	const [issue] = issues.filter((i) => (i.kind as string) === kind);
	const only = { ...lifecycle, issues: async () => [issue] } as never;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={only}>
			<SyncIssues />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const labels = tree.root
		.findAll((n) => typeof n.type === "string" && !!n.props.onClick)
		.map((n) => n.props.accessibilityLabel as string);
	expect(labels.sort()).toEqual([...want]);
	const label = want.find((l) => l.startsWith("Try") === (calls === "retry"));
	const button = tree.root.findAll(
		(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
	)[0];
	retry.mockClear();
	discard.mockClear();
	await act(async () => (button?.props.onPress as unknown as () => void)?.());
	expect((calls === "retry" ? retry : discard).mock.calls).toEqual([
		[issue?.id],
	]);
});
