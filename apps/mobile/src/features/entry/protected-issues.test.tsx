import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Discarded, Issue } from "@retrospend/device-server";
import { useState } from "react";
import { accountScope } from "@/data/scope";
import { PartialNote } from "@/features/read/PartialNote";
import { protectionRun } from "@/features/settings/protection/run";
import { loadMessages, SUPPORTED_LOCALES } from "@/lib/i18n";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
} from "@/protection/lifecycle-context";
import { disk, File } from "../../../test/fileSystem";
import { act, flush, mount, world } from "../../../test/harness";
import {
	actionsOf,
	ISSUE_ACTIONS,
	type IssueKind,
	REFUSALS,
} from "./issueKinds";
import { KeepAction } from "./KeepAction";
import { SyncIssues } from "./SyncIssues";

jest.mock("./parked", () => ({
	useParkedEntries: () => ({ entries: [] }),
}));
jest.mock("./changeWords", () => ({
	useChangeWords: () => ({
		money: (m: { minor: number; currency: string }) =>
			`${m.currency} ${m.minor}`,
		marked: (text: string) => text,
	}),
}));
jest.mock("@/features/write/useFigureLabel", () => ({
	useFigureLabel: () => (id: string) => ({ name: id, inline: id }),
}));
jest.mock("@/lib/money", () => ({
	useFormatMoney: () => ({
		format: (m: { minor: number; currency: string }) =>
			`${m.currency} ${m.minor}`,
	}),
}));
let mockProtected = true;
jest.mock("@/protection/useProtected", () => ({
	useProtected: () => mockProtected,
}));
type Buttons = { style?: string; onPress?: () => void }[];
const mockAlert = jest.fn(
	(_title: string, _message: string | undefined, _buttons: Buttons) =>
		undefined,
);
jest.mock("@/ui/alert", () => ({
	showAlert: (...given: Parameters<typeof mockAlert>) => mockAlert(...given),
}));

jest.mock("expo-file-system", () => require("../../../test/fileSystem"));
/** What was handed to the system, as it was then. */
const mockSaved: { name: string; text: string }[] = [];
let mockSave = async (): Promise<boolean | null> => true;
jest.mock("@/lib/share", () => ({
	saveFile: async (file: { name: string; textSync(): string }) => {
		mockSaved.push({ name: file.name, text: file.textSync() });
		return mockSave();
	},
}));

const mockPush = jest.fn();
let mockPath = "/budget";
jest.mock("expo-router", () => ({
	useFocusEffect: (effect: () => void) =>
		require("react").useEffect(effect, [effect]),
	usePathname: () => mockPath,
	router: { push: (path: string) => mockPush(path) },
}));
const mockSheet = jest.fn((_props: Record<string, unknown>) => null);
jest.mock("@/features/wealth/AccountSheets", () => ({
	AccountSheets: (props: Record<string, unknown>) => mockSheet(props),
}));

const action = { route: ["expenses", "create"], input: { title: "Coffee" } };
const issues = [
	{ id: "a", kind: "refused", action, error: {} },
	{ id: "b", kind: "overwritten", action, clashes: [] },
	{ id: "c", kind: "unreadable", why: "newer_app", discarding: "refused" },
	{ id: "d", kind: "altered", discarding: "gives_up" },
	{ id: "e", kind: "older", discarding: "takes_servers" },
	{ id: "f", kind: "forked", discarding: "takes_servers" },
	{ id: "g", kind: "missing", discarding: "takes_servers" },
	{ id: "h", kind: "withheld", discarding: "refused" },
	{ id: "n", kind: "unproven", discarding: "refused", mayLeave: true },
	{ id: "i", kind: "dropped" },
	{ id: "j", kind: "held", action },
	{
		id: "m",
		kind: "check_balance",
		account: { id: "acc-1", name: "Wallet" },
		budget: { id: "b1", name: "Personal" },
		discarding: "confirms",
		seen: "1018",
	},
	{
		id: "k",
		kind: "set_aside",
		at: "2026-12-24T10:00:00.000Z",
		rows: [
			{
				table: "AccountLeg",
				change: "added",
				mine: {
					currency: "ARS",
					amount: "-5000",
					date: "2026-10-05T15:00:00.000Z",
				},
				was: null,
			},
			{
				table: "Expense",
				change: "added",
				mine: {
					title: "Taxi",
					currency: "ARS",
					amount: "5000.00000000",
					date: "2026-10-05T15:00:00.000Z",
				},
				was: null,
			},
			{
				table: "Category",
				change: "added",
				mine: { name: "Trips" },
				was: null,
			},
		],
	},
] as unknown as Issue[];

const retry = jest.fn(async () => ({ ok: false, reason: "offline" }) as const);
const discard = jest.fn(
	async (_id: string, _kind: string, _seen?: string): Promise<Discarded> =>
		"done",
);
const ars = (minor: number) => ({ minor, currency: "ARS" });
const taxi = {
	changes: [
		{
			...{ id: "spent", currency: "ARS", before: ars(0), after: ars(500000) },
			...{ delta: ars(500000), figureAfter: [ars(500000)] },
		},
	],
	unchanged: [{ id: "netWorth", lines: [ars(100)] }],
	unavailable: [],
};
/** Cash to Bank, and 40.00 from Fun to Trips: no total says any of it. */
const between = {
	changes: [
		{
			...{ id: "accounts.balance", currency: "ARS" },
			...{ before: ars(1), after: ars(2), delta: ars(1), figureAfter: [] },
		},
	],
	unchanged: [{ id: "spent", lines: [ars(100)] }],
	unavailable: [],
	detail: {
		kind: "sync.keep",
		result: {
			accounts: [
				...[{ accountId: "a", name: "Cash", before: ars(100), after: ars(50) }],
				...[{ accountId: "b", name: "Bank", before: ars(10), after: ars(60) }],
			],
			envelopes: [{ id: "f", name: "Fun", before: ars(90), after: ars(50) }],
		},
	},
};
const previewKeep = jest.fn(async () => ({ ok: true, diff: taxi }) as const);
const lifecycle = {
	issues: async () => issues,
	retry,
	discard,
	previewKeep,
	subscribe: () => () => undefined,
} as unknown as ProtectionLifecycle;

it("says each kind in words, with Retry only where it can help", async () => {
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={lifecycle}>
			<SyncIssues padded />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	for (const words of [
		"This change can't be saved as it is.",
		"Two phones changed this, and the later change stayed.",
		"A newer version of the app made this record. Update the app to read it.",
		"Protection was turned off or on again on another phone. This change waits here.",
		"The server was restored and no longer has this.",
		"Discarding loses it for good. Another phone may still have it, so open the app there first.",
		"This record was changed outside your devices.",
		"The server sent an older version of this record.",
		"The server has a different copy of this record.",
		"The server no longer has this record.",
		"The server is holding back a record, or sent an old copy of one.",
		"The server lost an upload it said it saved, but this phone still has it.",
		"Check the balance of Wallet",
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
	expect(retry).toHaveBeenCalledWith("a", "refused");
	expect(retry).toHaveBeenCalledTimes(1);
	expect(world.toast.show).toHaveBeenCalled();
});

it("says that records may be missing, also with no issue to list", async () => {
	const shown = async (isPartial: boolean) => {
		const tree = await mount(
			<ProtectionLifecycleContext.Provider
				value={{
					...lifecycle,
					issues: async () => [],
					isPartial: async () => isPartial,
				}}
			>
				<SyncIssues padded />
				<PartialNote />
			</ProtectionLifecycleContext.Provider>,
		);
		await flush();
		return JSON.stringify((tree as never as { toJSON(): unknown }).toJSON());
	};
	const partial = await shown(true);
	expect(partial.split("Some records may be missing here.")).toHaveLength(3);
	// Nothing to sync, so nothing says "Couldn't sync".
	expect(partial).not.toContain("Couldn't sync");
	expect(await shown(false)).toBe("null");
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
		const said = [
			...kinds.filter(
				(k) => k !== "held" && k !== "set_aside" && k !== "unproven",
			),
			"check_balance_budget",
			"check_balance_first",
			"balanceRight",
			"held",
			"other_period",
			"set_aside_added",
			"set_aside_edited",
			"set_aside_removed",
			"newer_app",
			"missing_key",
			"lastCopy",
			"giveUpBalance",
		];
		expect(new Set(said.map((k) => words[k] || k)).size).toBe(said.length);
		for (const kind of said) {
			expect([locale, kind, typeof words[kind]]).toEqual([
				locale,
				kind,
				"string",
			]);
			if (locale !== "en")
				expect(words[kind]).not.toBe(english[kind as keyof typeof english]);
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
			<SyncIssues padded />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain(
		"We couldn't confirm that your category or envelope was saved.",
	);
	expect(json).not.toContain("This change can't be saved as it is.");
});

it("says of a held change that it waits for an earlier one", async () => {
	const held = { id: "w", kind: "refused", action, error: { code: "held" } };
	const tree = await mount(
		<ProtectionLifecycleContext.Provider
			value={{ ...lifecycle, issues: async () => [held] } as never}
		>
			<SyncIssues padded />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	const json = JSON.stringify(
		(tree as never as { toJSON(): unknown }).toJSON(),
	);
	expect(json).toContain("This change waits for an earlier one.");
	expect(json).not.toContain("This change can't be saved as it is.");
});

it("says of a change that nothing holds any more that it is not synced yet, and Try again sends it", async () => {
	const free = {
		id: "w",
		kind: "refused",
		action,
		error: { code: "not_sent" },
	};
	const again = jest.fn(async () => ({ ok: true }) as const);
	const screen = await screenOf([free as unknown as Issue], { retry: again });
	expect(screen.text()).toContain("Not synced yet");
	expect(screen.text()).not.toContain("This change waits for an earlier one.");
	expect(screen.text()).not.toContain("This change can't be saved as it is.");
	await screen.press("Try again, Coffee");
	expect(again).toHaveBeenCalledWith("w", "refused");
});

describe("a choice while protection is off", () => {
	const choice = issues.find((i) => i.kind === "set_aside") as Extract<
		Issue,
		{ kind: "set_aside" }
	>;
	const LUNCH = {
		...{ table: "Expense", change: "edited", columns: ["title"] },
		mine: { title: "Supper" },
		was: { title: "Lunch" },
	} as unknown as (typeof choice.rows)[number];
	const whole = {
		...choice,
		rows: [...choice.rows, LUNCH],
		keeps: "export",
	} as Issue;
	/** On the page. Not `padded`: in the composer, whose sheet covers the app's toast. */
	const opened = async (issue: Issue, padded = true) => {
		const only = { ...lifecycle, issues: async () => [issue] } as never;
		const tree = await mount(
			<ProtectionLifecycleContext.Provider value={only}>
				<SyncIssues padded={padded} />
			</ProtectionLifecycleContext.Provider>,
		);
		await flush();
		return tree;
	};
	type Tree = Awaited<ReturnType<typeof opened>>;
	const named = (tree: Tree, label: string) =>
		tree.root.findAll(
			(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
		)[0]?.props as { onPress: () => void; disabled?: boolean } | undefined;
	const EXPORT = "Export this record, Taxi";
	/** Taps it, and answers the question before a readable copy. */
	async function exported(tree: Tree, isYes = true) {
		await act(async () => named(tree, EXPORT)?.onPress());
		const [title, , buttons] = mockAlert.mock.calls.at(-1) ?? [];
		expect(title).toBe("Export a readable copy?");
		await act(async () => buttons?.at(isYes ? -1 : 0)?.onPress?.());
		await flush();
	}
	beforeEach(() => {
		mockProtected = false;
		mockAlert.mockClear();
		mockSaved.length = 0;
		discard.mockClear();
		world.toast.show.mockClear();
	});
	afterEach(() => {
		mockProtected = true;
		mockSave = async () => true;
	});

	it("offers the file and no Keep, and lets go only once the file was tapped", async () => {
		const tree = await opened(whole);
		expect(named(tree, "Keep, Taxi")).toBeUndefined();
		expect(named(tree, "Discard, Taxi")?.disabled).toBe(true);
		await exported(tree, false);
		expect(mockSaved).toEqual([]);
		expect(named(tree, "Discard, Taxi")?.disabled).toBe(true);
		await exported(tree);
		expect(world.toast.show).toHaveBeenCalledWith({ message: "Data exported" });
		// It still asks, and only then lets go.
		await act(async () => named(tree, "Discard, Taxi")?.onPress());
		const [title, , buttons] = mockAlert.mock.calls.at(-1) ?? [];
		expect(title).toBe("Discard it for good?");
		expect(discard).not.toHaveBeenCalled();
		await act(async () => buttons?.at(-1)?.onPress?.());
		await flush();
		expect(discard).toHaveBeenCalledWith("k", "set_aside");
	});

	it("the file has every row of the choice, and does not stay on the phone", async () => {
		await exported(await opened(whole));
		expect(mockSaved).toHaveLength(1);
		const [{ name, text }] = mockSaved as [{ name: string; text: string }];
		expect(name).toBe("records.json");
		expect(JSON.parse(text)).toEqual([
			...choice.rows.map(({ table, change, mine }) => ({
				table,
				change,
				row: mine,
			})),
			{
				...{ table: "Expense", change: "edited", columns: ["title"] },
				row: { title: "Supper" },
			},
		]);
		expect([...disk.keys()].join()).not.toContain("records.json");
	});

	/** What `saveFile` (lib/share.ts, share.test.ts) comes to on each system, and what the row does with it. */
	it.each<[string, () => Promise<boolean | null>, string | null, boolean]>([
		[
			"Android, saved where the person chose",
			async () => true,
			"Data exported",
			true,
		],
		["Android, backed out of choosing a place", async () => false, null, false],
		[
			"Android without a way to choose, after the share sheet",
			async () => null,
			null,
			true,
		],
		[
			"iPhone and iPad, after the share sheet, which never says how it was left",
			async () => null,
			null,
			true,
		],
		[
			"either, it could not be saved or shared",
			async () => {
				throw new Error("no share sheet");
			},
			"Couldn't export.",
			true,
		],
	])("%s", async (_, save, said, opens) => {
		mockSave = save;
		const tree = await opened(whole);
		await exported(tree);
		expect(mockSaved).toHaveLength(1);
		expect(world.toast.show.mock.calls).toEqual(
			said === null ? [] : [[{ message: said }]],
		);
		expect(named(tree, "Discard, Taxi")?.disabled).toBe(!opens);
		// It can be done again.
		expect(named(tree, EXPORT)?.disabled).toBe(false);
	});

	it.each(["create", "write"] as const)(
		"without room for the file (%s) it says so, leaves none of it, and the row goes on",
		async (step) => {
			const full = jest.spyOn(File.prototype, step).mockImplementation(() => {
				throw new Error("no space left");
			});
			const tree = await opened(whole);
			await exported(tree);
			full.mockRestore();
			expect(world.toast.show).toHaveBeenCalledWith({
				message: "Couldn't export.",
			});
			expect([...disk.keys()].join()).not.toContain("records.json");
			expect(named(tree, EXPORT)?.disabled).toBe(false);
			expect(named(tree, "Discard, Taxi")?.disabled).toBe(false);
		},
	);

	it("in the composer the row says how the file ended, and no toast under the sheet", async () => {
		const tree = await opened(whole, false);
		const text = () =>
			JSON.stringify((tree as never as { toJSON(): unknown }).toJSON());
		mockSave = async () => {
			throw new Error("no share sheet");
		};
		await exported(tree);
		expect(text()).toContain("Couldn't export.");
		mockSave = async () => true;
		await exported(tree);
		expect(text()).not.toContain("Couldn't export.");
		expect(text()).toContain("Data exported");
		expect(world.toast.show).not.toHaveBeenCalled();
	});

	it("two quick taps ask once, and the answer No lets it be asked again", async () => {
		const tree = await opened(whole);
		await act(async () => {
			const { onPress } = named(tree, EXPORT) ?? {};
			onPress?.();
			onPress?.();
		});
		expect(mockAlert).toHaveBeenCalledTimes(1);
		await act(async () => mockAlert.mock.calls[0]?.[2][0]?.onPress?.());
		await exported(tree);
		expect(mockSaved).toHaveLength(1);
	});

	it("says what it is: after a restore, and after a period that ended, where nothing was restored", async () => {
		const lines = async (issue: Issue) => {
			const tree = (await opened(issue)) as never as { toJSON(): unknown };
			return JSON.stringify(tree.toJSON());
		};
		const removed = [
			{ ...LUNCH, change: "removed", mine: null, columns: undefined },
		];
		for (const [rows, restored, ended] of [
			[
				choice.rows,
				"The server was restored and no longer has this.",
				"The server doesn't have this.",
			],
			[
				[LUNCH],
				"The server was restored to before this change.",
				"The server doesn't have this change.",
			],
			[
				removed,
				"You deleted this, and the restored server has it again.",
				"You deleted this, and the server still has it.",
			],
		]) {
			const one = { ...choice, rows } as Issue;
			const before = await lines(one);
			expect(before).toContain(restored);
			expect(before).not.toContain(ended);
			const after = await lines({ ...one, ended: true } as Issue);
			expect(after).toContain(ended);
			expect(after).not.toContain("restored");
		}
	});

	it("a deletion that was lost needs no file: its row is on the server", async () => {
		const gone = {
			...choice,
			keeps: "export",
			rows: [{ ...LUNCH, change: "removed", mine: null, columns: undefined }],
		} as Issue;
		const tree = await opened(gone);
		expect(named(tree, "Export this record, Lunch")).toBeUndefined();
		expect(named(tree, "Keep, Lunch")?.disabled).toBe(false);
	});

	/** The list says that the server takes it (device-sync, plain-expense.ts). */
	const { keeps: _, ...plain } = {
		...whole,
		ended: true,
		rows: choice.rows.filter(({ table }) => table === "Expense"),
	} as Extract<Issue, { kind: "set_aside" }>;

	it("a plain expense has Keep, with the file beside it, and can be let go of without one", async () => {
		const tree = await opened(plain);
		const labels = tree.root
			.findAll((n) => typeof n.type === "string" && !!n.props.onClick)
			.map((n) => n.props.accessibilityLabel as string);
		expect(labels).toEqual(["Keep, Taxi", EXPORT, "Discard, Taxi"]);
		expect(named(tree, "Keep, Taxi")?.disabled).toBe(false);
		expect(named(tree, "Discard, Taxi")?.disabled).toBe(false);
		// It is still the last copy, so it asks.
		await act(async () => named(tree, "Discard, Taxi")?.onPress());
		expect(mockAlert.mock.calls.at(-1)?.[0]).toBe("Discard it for good?");
		expect(discard).not.toHaveBeenCalled();
	});

	it("Keep opens the sheet with what changes, and its toast takes it back", async () => {
		const keep = jest.fn(async () => ({ ok: true, undo: "token" }) as const);
		const undoKeep = jest.fn(async () => ({ ok: true }) as const);
		const screen = await screenOf([plain], { retry: keep, undoKeep });
		expect(screen.text()).toContain("The server doesn't have this.");
		await screen.press("Keep, Taxi");
		expect(screen.isOpen("Keep Taxi?")).toBe(true);
		expect(screen.text()).toContain("ARS 500000");
		expect(keep).not.toHaveBeenCalled();
		await screen.press("Keep");
		expect(keep).toHaveBeenCalledWith("k", "set_aside");
		expect(screen.isOpen("Keep Taxi?")).toBe(false);
		const { message, undo } = (world.toast.show.mock.calls.at(-1)?.[0] ??
			{}) as {
			message?: string;
			undo?: { onUndo: () => Promise<unknown> };
		};
		expect(message).toBe("Kept Taxi");
		await act(async () => void (await undo?.onUndo()));
		expect(undoKeep).toHaveBeenCalledWith("token");
	});

	it.each([
		["changed_since", "This was changed since, so it stays as it is now."],
		["not_found", "Something this needs no longer exists."],
		["cannot_keep", "This can't be kept."],
	])(
		"refused as %s it says why, opens no sheet, and the file is still there",
		async (detail, words) => {
			const screen = await screenOf([plain], {
				previewKeep: async () => ({ ok: false, detail }) as never,
			});
			await screen.press("Keep, Taxi");
			expect(world.toast.show).toHaveBeenCalledWith({ message: words });
			expect(screen.isOpen("Keep Taxi?")).toBe(false);
			expect(screen.has(EXPORT)).toBe(true);
		},
	);

	it("one that can be kept here is as before", async () => {
		mockProtected = true;
		const tree = await opened(choice);
		expect(named(tree, EXPORT)).toBeUndefined();
		expect(named(tree, "Keep, Taxi")).toBeDefined();
		expect(named(tree, "Discard, Taxi")?.disabled).toBe(false);
	});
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
			<SyncIssues padded />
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
		[issue?.id, kind],
	]);
});

/** The screen over these issues, and its text actions by their labels. */
async function screenOf(listed: Issue[], over: object = {}) {
	const tree = await mount(
		<ProtectionLifecycleContext.Provider
			value={{ ...lifecycle, issues: async () => listed, ...over } as never}
		>
			<SyncIssues padded />
		</ProtectionLifecycleContext.Provider>,
	);
	await flush();
	return {
		unmount: () => act(async () => tree.unmount()),
		swipeAway: (title: string) =>
			act(async () => {
				const [sheet] = tree.root.findAll(
					(n) => n.props.title === title && "onClose" in n.props,
				);
				(sheet?.props.onClose as (() => void) | undefined)?.();
			}),
		isOpen: (title: string) =>
			tree.root.findAll(
				(n) => n.props.title === title && n.props.visible === true,
			).length > 0,
		has: (label: string) =>
			tree.root.findAll((n) => n.props.accessibilityLabel === label).length > 0,
		text: () =>
			JSON.stringify((tree as never as { toJSON(): unknown }).toJSON()),
		press: (label: string) => {
			const [button] = tree.root.findAll(
				(n) =>
					"onPress" in n.props &&
					(n.props.accessibilityLabel ?? n.props.label) === label,
			);
			if (!button) return null;
			const { onPress } = button.props as { onPress: () => void };
			return act(async () => onPress());
		},
	};
}
type Screen = Awaited<ReturnType<typeof screenOf>>;
const only = (id: string) => issues.filter((i) => i.id === id);

it("names what was set aside with its amount and day, never a table, and Keep puts it back", async () => {
	const keep = jest.fn(async () => ({ ok: true, undo: "token" }) as const);
	const undoKeep = jest.fn(async () => ({ ok: true }) as const);
	const screen = await screenOf(only("k"), { retry: keep, undoKeep });
	expect(screen.text()).toContain("Taxi");
	expect(screen.text()).toContain("ARS 500000 \u00b7 Oct 5 \u00b7 1 more");
	for (const table of ["Expense", "AccountLeg", "Category"])
		expect(screen.text()).not.toContain(table);
	expect(screen.has("Try again, Taxi")).toBe(false);
	world.toast.show.mockClear();
	// First what it changes and what it does not, and nothing is written.
	await screen.press("Keep, Taxi");
	expect(previewKeep).toHaveBeenCalledWith("k");
	expect(screen.isOpen("Keep Taxi?")).toBe(true);
	expect(screen.text()).toContain("ARS 500000");
	expect(screen.text()).toContain("netWorth");
	expect(keep).not.toHaveBeenCalled();
	await screen.press("Keep");
	expect(keep).toHaveBeenCalledWith("k", "set_aside");
	expect(screen.isOpen("Keep Taxi?")).toBe(false);
	const [toast] = world.toast.show.mock.lastCall ?? [];
	expect(toast).toMatchObject({ message: "Kept Taxi" });
	// And the way back.
	await act(async () => toast?.undo?.onUndo());
	expect(undoKeep).toHaveBeenCalledWith("token");
	expect(world.toast.show).toHaveBeenLastCalledWith({ message: "Undone" });
});

// The restored server has the expense again: keeping this choice deletes it,
// and letting go of it leaves it.
const removed = {
	...only("k")[0],
	rows: [
		{
			table: "Expense",
			change: "removed",
			mine: null,
			was: { title: "Taxi", currency: "ARS", amount: "5000.00000000" },
		},
	],
} as unknown as Issue;

it("says a kept removal deletes, on the row, the question, the button and the toast", async () => {
	const keep = jest.fn(async () => ({ ok: true, undo: "token" }) as const);
	const screen = await screenOf([removed], { retry: keep });
	expect(screen.has("Keep, Taxi")).toBe(true);
	world.toast.show.mockClear();
	await screen.press("Delete, Taxi");
	expect(screen.isOpen("Delete Taxi?")).toBe(true);
	expect(screen.has("Keep")).toBe(false);
	await screen.press("Delete");
	expect(keep).toHaveBeenCalledWith("k", "set_aside");
	const [toast] = world.toast.show.mock.lastCall ?? [];
	expect(toast).toMatchObject({ message: "Deleted Taxi" });
});

it("says a discarded removal leaves the expense, in the question and after", async () => {
	const screen = await screenOf([removed], {});
	mockAlert.mockClear();
	discard.mockClear();
	world.toast.show.mockClear();
	await screen.press("Keep, Taxi");
	const [title, , buttons] = mockAlert.mock.lastCall ?? [];
	expect(title).toBe("Keep Taxi?");
	const yes = buttons?.[1] as {
		text?: string;
		style?: string;
		onPress?(): void;
	};
	expect(yes).toMatchObject({ text: "Keep", style: "default" });
	await act(async () => yes.onPress?.());
	expect(discard).toHaveBeenCalledWith("k", "set_aside");
	expect(world.toast.show).toHaveBeenLastCalledWith({ message: "Kept Taxi" });
});

it("says why a removal cannot be kept in words about deleting", async () => {
	const screen = await screenOf([removed], {
		previewKeep: async () => ({ ok: false, detail: "month_closed" }) as never,
	});
	await screen.press("Delete, Taxi");
	expect(world.toast.show).toHaveBeenLastCalledWith({
		message: "That month is closed, so this can't be deleted.",
	});
});

it("asks about a change that has no name of its own in words of their own", async () => {
	const nameless = {
		...only("k")[0],
		rows: [{ table: "AccountLeg", change: "edited", mine: {}, was: null }],
	} as unknown as Issue;
	const keep = jest.fn(async () => ({ ok: true, undo: "token" }) as const);
	const screen = await screenOf([nameless], { retry: keep });
	await screen.press("Keep, A change");
	expect(screen.isOpen("Keep this change?")).toBe(true);
	await screen.press("Keep");
	const [toast] = world.toast.show.mock.lastCall ?? [];
	expect(toast).toMatchObject({ message: "Change kept" });
});

it("the Keep sheet names each account and envelope that moves, from what to what", async () => {
	const screen = await screenOf(only("k"), {
		previewKeep: async () => ({ ok: true, diff: between }),
	});
	await screen.press("Keep, Taxi");
	for (const line of [
		"Cash, ARS 100 to ARS 50",
		"Bank, ARS 10 to ARS 60",
		"Fun left, ARS 90 to ARS 50",
	])
		expect(screen.has(line)).toBe(true);
	expect(screen.text()).not.toContain("accounts.balance");
	expect(screen.text()).toContain(
		"Nothing else changes: spent stays as it is.",
	);
});

it("the Keep sheet names the month of an envelope that moves in another one", async () => {
	const next = {
		...between,
		detail: {
			kind: "sync.keep",
			result: {
				accounts: [],
				envelopes: between.detail.result.envelopes.map((e) => ({
					...e,
					month: 202611,
				})),
			},
		},
	};
	const screen = await screenOf(only("k"), {
		previewKeep: async () => ({ ok: true, diff: next }),
	});
	await screen.press("Keep, Taxi");
	expect(screen.has("Fun left in November, ARS 90 to ARS 50")).toBe(true);
});

it("Keep asks once more, and shows what became of it instead of writing something else", async () => {
	const keep = jest.fn(async () => ({ ok: true }) as const);
	let diff: object = taxi;
	const ask = jest.fn(async () => ({ ok: true, diff }));
	const screen = await screenOf(only("k"), { retry: keep, previewKeep: ask });
	await screen.press("Keep, Taxi");
	expect(screen.text()).toContain("ARS 500000");
	// Another phone changed it while the sheet was open.
	diff = between;
	await screen.press("Keep");
	expect(keep).not.toHaveBeenCalled();
	expect(screen.isOpen("Keep Taxi?")).toBe(true);
	expect(screen.has("Cash, ARS 100 to ARS 50")).toBe(true);
	await screen.press("Keep");
	expect(keep).toHaveBeenCalledTimes(1);
	expect(ask).toHaveBeenCalledTimes(3);
});

it("Keep writes at once when only what the sheet does not show has changed", async () => {
	const keep = jest.fn(async () => ({ ok: true }) as const);
	let diff: object = taxi;
	const screen = await screenOf(only("k"), {
		retry: keep,
		previewKeep: async () => ({ ok: true, diff }),
	});
	await screen.press("Keep, Taxi");
	diff = { ...taxi, unchanged: [{ id: "netWorth", lines: [ars(200)] }] };
	await screen.press("Keep");
	expect(keep).toHaveBeenCalledTimes(1);
});

it.each([
	["cancelled", (s: Screen) => s.press("Cancel")],
	["swiped away", (s: Screen) => s.swipeAway("Keep Taxi?")],
	["gone with its choice", (s: Screen) => s.unmount()],
])(
	"Keep writes nothing once its sheet is %s while it looks again",
	async (_how, leave) => {
		const keep = jest.fn(async () => ({ ok: true }) as const);
		const looks: ((answer: object) => void)[] = [];
		let isSlow = false;
		const previewKeep = () =>
			isSlow
				? new Promise<object>((done) => looks.push(done))
				: Promise.resolve({ ok: true, diff: taxi });
		const screen = await screenOf(only("k"), { retry: keep, previewKeep });
		await screen.press("Keep, Taxi");
		isSlow = true;
		await screen.press("Keep");
		isSlow = false;
		expect(looks).toHaveLength(1);
		world.toast.show.mockClear();
		await leave(screen);
		await act(async () => looks[0]?.({ ok: true, diff: taxi }));
		expect(keep).not.toHaveBeenCalled();
		expect(said()).toEqual([]);
	},
);

it("says one thing to two quick taps on Keep", async () => {
	let isKept = false;
	const keep = jest.fn(async () => {
		const was = isKept;
		isKept = true;
		return was
			? { ok: false, reason: "failed", detail: "not_listed" }
			: { ok: true };
	});
	const screen = await screenOf(only("k"), { retry: keep });
	await screen.press("Keep, Taxi");
	world.toast.show.mockClear();
	// The second lands before the first one's answer has drawn anything.
	await act(async () => {
		void screen.press("Keep");
		void screen.press("Keep");
	});
	await flush();
	expect(said()).toEqual(["Kept Taxi"]);
});

it("says nothing when the second look fails after Cancel", async () => {
	let fail: () => void = () => undefined;
	let isSlow = false;
	const previewKeep = () =>
		isSlow
			? new Promise<object>((_, reject) => {
					fail = () => reject(new Error("gone"));
				})
			: Promise.resolve({ ok: true, diff: taxi });
	const screen = await screenOf(only("k"), { previewKeep });
	await screen.press("Keep, Taxi");
	isSlow = true;
	await screen.press("Keep");
	world.toast.show.mockClear();
	await screen.press("Cancel");
	await act(async () => fail());
	expect(said()).toEqual([]);
});

let turnTo: (id: string) => void = () => undefined;
function Turning() {
	const [id, setId] = useState("one");
	turnTo = setId;
	const tell = () => undefined;
	return <KeepAction disabled={false} id={id} name={id} tell={tell} />;
}
it("Keep writes nothing when another choice took its place while it looks again", async () => {
	const keep = jest.fn(async () => ({ ok: true }) as const);
	const looks: ((answer: object) => void)[] = [];
	const previewKeep = jest
		.fn<Promise<object>, []>()
		.mockResolvedValueOnce({ ok: true, diff: taxi })
		.mockImplementationOnce(() => new Promise((done) => looks.push(done)));
	const value = { ...lifecycle, retry: keep, previewKeep } as never;
	const tree = await mount(
		<ProtectionLifecycleContext.Provider value={value}>
			<Turning />
		</ProtectionLifecycleContext.Provider>,
	);
	const press = (label: string) =>
		act(async () => {
			const [button] = tree.root.findAll(
				(n) =>
					"onPress" in n.props &&
					(n.props.accessibilityLabel ?? n.props.label) === label,
			);
			(button?.props.onPress as (() => void) | undefined)?.();
		});
	await press("Keep, one");
	await press("Keep");
	expect(looks).toHaveLength(1);
	await act(async () => turnTo("two"));
	await act(async () => looks[0]?.({ ok: true, diff: taxi }));
	expect(keep).not.toHaveBeenCalled();
});

it("Keep says why when it can no longer be kept, and closes", async () => {
	const keep = jest.fn(async () => ({ ok: true }) as const);
	let answer: object = { ok: true, diff: taxi };
	const screen = await screenOf(only("k"), {
		retry: keep,
		previewKeep: async () => answer,
	});
	await screen.press("Keep, Taxi");
	world.toast.show.mockClear();
	answer = { ok: false, detail: "month_closed" };
	await screen.press("Keep");
	expect(keep).not.toHaveBeenCalled();
	expect(screen.isOpen("Keep Taxi?")).toBe(false);
	expect(said()).toEqual(["That month is closed, so this can't be kept."]);
});

it.each([
	["changed_since", "This was changed since, so it stays as it is now."],
	["undo_not_valid", "This can't be undone anymore."],
	["internal", "Couldn't undo. It may have changed already."],
])("an undo of a Keep refused with %s says why", async (detail, words) => {
	const screen = await screenOf(only("k"), {
		retry: async () => ({ ok: true, undo: "token" }),
		undoKeep: async () => ({ ok: false, reason: "failed", detail }),
	});
	await screen.press("Keep, Taxi");
	await screen.press("Keep");
	const [toast] = world.toast.show.mock.lastCall ?? [];
	await act(async () => toast?.undo?.onUndo());
	expect(said().at(-1)).toBe(words);
});

it.each([
	["k", "Discard, Taxi", undefined],
	// Nobody can read it, so it may be the leg of a deleted expense.
	["d", "Discard, A record", "A balance may be off afterward."],
])(
	"asks before the last copy of %s is given up",
	async (id, label, warning) => {
		discard.mockClear();
		mockAlert.mockClear();
		const screen = await screenOf(only(id));
		await screen.press(label);
		expect(mockAlert).toHaveBeenCalledWith(
			"Discard it for good?",
			warning,
			expect.any(Array),
		);
		expect(discard).not.toHaveBeenCalled();
		const buttons = mockAlert.mock.calls[0]?.[2] ?? [];
		await act(async () =>
			buttons.find((b) => b.style === "destructive")?.onPress?.(),
		);
		expect(discard).toHaveBeenCalledWith(id, only(id)[0]?.kind);
	},
);

it("letting go of a record does what the store says it does, and nothing when it does not say", () => {
	const away = (kind: string, discarding?: string) =>
		actionsOf({ id: "r", kind, discarding } as never).away;
	const says = ["takes_servers", "puts_back", "gives_up", "refused", undefined];
	for (const kind of ["unreadable", "altered", "withheld", "missing"])
		expect(says.map((d) => away(kind, d))).toEqual([
			"discard",
			"discard",
			"giveUp",
			null,
			null,
		]);
	// These name no record, so nothing about one changes them.
	expect(away("set_aside", "refused")).toBe("giveUp");
	expect(away("dropped", "refused")).toBe("dismiss");
});

it("says why a record cannot be read, and warns only where letting go loses it", async () => {
	const record = (why: string, discarding: string) =>
		({ id: "r", kind: "unreadable", why, discarding }) as unknown as Issue;
	const lost = "Discarding loses it for good.";
	const key = await screenOf([record("missing_key", "gives_up")]);
	expect(key.text()).toContain(
		"This phone doesn't have the key for this record.",
	);
	expect(key.text()).toContain(lost);
	const copy = await screenOf([record("missing_key", "puts_back")]);
	expect(copy.text()).not.toContain(lost);
});

describe("a vault that nothing proves", () => {
	// The vault is no record: its row is called by its line (test/vault-row.test.tsx).
	const HELD =
		"The server is holding back a record, or sent an old copy of one.";
	const LOST = "Some records may be lost. We can't tell how many.";
	const exported = `Export your data, ${HELD}`;
	const leave = `Turn off without the lost records, ${HELD}`;
	const withheld = {
		...{ id: "h", kind: "withheld", discarding: "refused" },
		...{ isHead: true, mayLeave: true },
	} as unknown as Issue;
	const opened = async (issue: Issue, padded: boolean) => {
		const all = {
			...lifecycle,
			issues: async () => [issue],
			turnOffWithout: async () => ({ ok: true }),
		} as unknown as ProtectionLifecycle;
		const tree = await mount(
			<ProtectionLifecycleContext.Provider value={all}>
				<SyncIssues padded={padded} />
			</ProtectionLifecycleContext.Provider>,
		);
		await flush();
		const find = (label: string) =>
			tree.root.findAll(
				(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
			)[0]?.props as { onPress: () => void } | undefined;
		const text = () =>
			JSON.stringify((tree as never as { toJSON(): unknown }).toJSON());
		return { find, text };
	};
	beforeEach(() => {
		mockPush.mockClear();
		mockAlert.mockClear();
		protectionRun.keepOnly(accountScope("https://example.test", "me1"));
	});
	afterEach(() => {
		mockPath = "/budget";
		protectionRun.keepOnly(null);
	});

	it.each([
		["held back", withheld, HELD],
		["the mark", only("n")[0] as Issue, LOST],
	])(
		"has the two ways out beside it, the export first: %s",
		async (_, issue, name) => {
			const { find, text } = await opened(issue, true);
			const exported = `Export your data, ${name}`;
			const leave = `Turn off without the lost records, ${name}`;
			expect(text().indexOf(exported)).toBeGreaterThan(0);
			expect(text().indexOf(leave)).toBeGreaterThan(text().indexOf(exported));
			await act(async () => find(exported)?.onPress());
			expect(mockAlert.mock.calls.at(-1)?.[0]).toBe("Export a readable copy?");
			await act(async () => find(leave)?.onPress());
			expect(
				protectionRun.get(accountScope("https://example.test", "me1")),
			).toEqual({ phase: "confirm", direction: "without" });
			expect(mockPush).toHaveBeenCalledWith("/settings/protection");
		},
	);

	it("says the mark in the words of the turn-off, and offers neither to try again nor to discard", async () => {
		const { text } = await opened(only("n")[0] as Issue, true);
		expect(text()).toContain(LOST);
		expect(text()).not.toContain("Try again");
		expect(text()).not.toContain("Discard");
	});

	it("opens the sheet where the person is, on the page itself", async () => {
		mockPath = "/settings/protection";
		const { find } = await opened(withheld, true);
		await act(async () => find(leave)?.onPress());
		expect(mockPush).not.toHaveBeenCalled();
	});

	it("has only the export in a list that is in a sheet, and none where the store offers no way out", async () => {
		const sheet = await opened(withheld, false);
		expect(sheet.find(exported)).toBeDefined();
		expect(sheet.find(leave)).toBeUndefined();
		const none = await opened(
			{ ...withheld, mayLeave: undefined } as Issue,
			true,
		);
		expect(none.find(exported)).toBeUndefined();
		expect(none.find(leave)).toBeUndefined();
	});
});

it("a record a newer app may read, or that the server withholds, cannot be given up", async () => {
	for (const id of ["c", "h"]) {
		const screen = await screenOf(only(id));
		expect(screen.has("Discard, A record")).toBe(false);
		expect(screen.has("Try again, A record")).toBe(true);
	}
});

it("a change of another protection period can be dropped, not tried", async () => {
	const screen = await screenOf(only("j"));
	expect(screen.has("Try again, Coffee")).toBe(false);
	expect(screen.has("Discard, Coffee")).toBe(true);
});

it.each([
	["in the composer", false],
	["on a page", true],
])(
	"a Try again, a Discard and a Keep that fail say so where the person sees it: %s",
	async (_, padded) => {
		const own = [...only("a"), ...only("k")];
		const value = {
			...lifecycle,
			issues: async () => own,
			discard: async () => {
				throw new Error("busy");
			},
			previewKeep: async () => ({ ok: false, detail: "month_closed" }),
		} as never;
		const tree = await mount(
			<ProtectionLifecycleContext.Provider value={value}>
				<SyncIssues padded={padded} />
			</ProtectionLifecycleContext.Provider>,
		);
		await flush();
		const press = async (label: string) => {
			world.toast.show.mockClear();
			const [button] = tree.root.findAll(
				(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
			);
			await act(async () =>
				(button?.props.onPress as (() => void) | undefined)?.(),
			);
			await flush();
		};
		for (const [label, words] of [
			["Try again, Coffee", null],
			["Discard, Coffee", null],
			["Keep, Taxi", "That month is closed, so this can't be kept."],
		] as const) {
			await press(label);
			const text = words ?? loadMessages("en").mobile.composer.sync.retryFailed;
			const shown = JSON.stringify(
				(tree as never as { toJSON(): unknown }).toJSON(),
			);
			expect([label, shown.includes(text)]).toEqual([label, !padded]);
			expect(world.toast.show.mock.calls).toEqual(
				padded ? [[{ message: text }]] : [],
			);
		}
	},
);

it("says nothing to two quick taps on Discard", async () => {
	let listed = only("b");
	const changed: (() => void)[] = [];
	const settle = jest
		.fn<Promise<"done" | "not_listed">, []>()
		.mockImplementation(async () => {
			const was = listed.length;
			listed = [];
			for (const tell of changed) tell();
			return was ? "done" : "not_listed";
		});
	const screen = await screenOf([], {
		issues: async () => listed,
		discard: settle,
		subscribe: (tell: () => void) => {
			changed.push(tell);
			return () => undefined;
		},
	});
	world.toast.show.mockClear();
	// The second lands before the first one's answer has drawn anything.
	await act(async () => {
		void screen.press("Discard, Coffee");
		void screen.press("Discard, Coffee");
	});
	await flush();
	expect(settle).toHaveBeenCalledTimes(2);
	expect(said()).toEqual([]);
	expect(screen.has("Discard, Coffee")).toBe(false);
});

it("once protection is off, an expense with its account can be read and discarded, not put back", async () => {
	mockProtected = false;
	const [choice] = only("k") as [Issue];
	const screen = await screenOf([{ ...choice, keeps: "export" } as Issue]);
	mockProtected = true;
	expect(screen.text()).toContain("Taxi");
	expect(screen.has("Keep, Taxi")).toBe(false);
	expect(screen.has("Discard, Taxi")).toBe(true);
});

const GENERAL = "Still can't send it. Try again later.";
const said = () => world.toast.show.mock.calls.map(([{ message }]) => message);

it.each([
	["month_closed", "That month is closed, so this can't be kept."],
	["not_enough_left", "That envelope no longer has enough left for this."],
	["changed_since", "This was changed since, so it stays as it is now."],
	[
		"make_again",
		"This budget change can't be kept. If it's missing in Budget, make it there again.",
	],
	["a_code_of_tomorrow", GENERAL],
	["toString", GENERAL],
	["cannot_retry", "There is nothing to try again here."],
	[
		"record_unreadable",
		"This phone can't read something this needs right now.",
	],
	["not_listed", "Another phone already settled this."],
	[undefined, GENERAL],
])("a Keep refused with %s says why", async (detail, words) => {
	const refused = async () => ({ ok: false, reason: "failed", detail });
	const early = await screenOf(only("k"), { previewKeep: refused });
	world.toast.show.mockClear();
	await early.press("Keep, Taxi");
	expect(early.isOpen("Keep Taxi?")).toBe(false);
	expect(said()).toEqual([words]);
	// Or only once it is written: something changed while the sheet was open.
	const late = await screenOf(only("k"), { retry: refused });
	world.toast.show.mockClear();
	await late.press("Keep, Taxi");
	await late.press("Keep");
	expect(said()).toEqual([words]);
});

it("a change the server refuses again was sent, so its code is not read as a Keep's", async () => {
	const refused = async () => ({
		ok: false,
		reason: "failed",
		detail: "not_found",
	});
	const screen = await screenOf(only("a"), { retry: refused });
	world.toast.show.mockClear();
	await screen.press("Try again, Coffee");
	expect(said()).toEqual([GENERAL]);
});

it.each([
	["DiscardRefused", "This can't be discarded right now."],
	["Error", GENERAL],
])("a discard that fails with %s says so", async (name, words) => {
	const fails = async () => {
		throw Object.assign(new Error("no"), { name });
	};
	const screen = await screenOf(only("e"), { discard: fails });
	world.toast.show.mockClear();
	await screen.press("Discard, A record");
	expect(said()).toEqual([words]);
});

it("has words for every reason device-sync itself gives to keep nothing", () => {
	const source = readFileSync(
		join(__dirname, "../../../../../packages/device-sync/src/keep.ts"),
		"utf8",
	);
	const codes = [...source.matchAll(/new CannotKeep\("(\w+)"\)/g)].map(
		([, code]) => code,
	);
	expect(codes.length).toBeGreaterThan(3);
	expect(codes.filter((code) => !Object.hasOwn(REFUSALS, code ?? ""))).toEqual(
		[],
	);
});

describe("an account whose balance has to be looked at", () => {
	const wallet = issues.find(({ id }) => id === "m") as Issue;

	it("is named, and its budget too when the account counts there", async () => {
		const counted = await screenOf([wallet]);
		expect(counted.text()).toContain("Check the balance of Wallet");
		expect(counted.text()).toContain(
			"The money in Personal may be out of date too.",
		);
		const alone = await screenOf([{ ...wallet, budget: null } as Issue]);
		expect(alone.text()).toContain("Check the balance of Wallet");
		expect(alone.text()).not.toContain("out of date");
		expect(alone.has("Try again, Wallet")).toBe(false);
	});

	/** The screen once the account was read: open, closed, or not to be read. */
	async function onceRead(closedAt: string | null | "never") {
		const account = { id: "acc-1", name: "Wallet", legs: [], closedAt };
		const get = jest.fn(async () => {
			if (closedAt === "never") throw new Error("offline");
			return account;
		});
		world.api = { accounts: { get } } as never;
		mockSheet.mockClear();
		discard.mockClear();
		const screen = await screenOf([wallet]);
		expect(get).toHaveBeenCalledWith({ id: "acc-1" });
		return { screen, account, open: () => mockSheet.mock.lastCall?.[0] };
	}

	it("opens Update balance on that account", async () => {
		const { screen, account, open } = await onceRead(null);
		expect(screen.has("Reopen account, Wallet")).toBe(false);
		await screen.press("Update balance, Wallet");
		expect(open()?.target).toEqual({ kind: "update", account });
		// The sheet says itself what it wrote; the question stays until the store drops it.
		expect(discard).not.toHaveBeenCalled();
	});

	it("offers Reopen for a closed account, which takes no new balance", async () => {
		const { screen, account, open } = await onceRead("2026-10-01");
		expect(screen.has("Update balance, Wallet")).toBe(false);
		await screen.press("Reopen account, Wallet");
		expect(open()?.target).toEqual({ kind: "reopen", account });
	});

	it("offers neither while nobody knows whether it is closed", async () => {
		const { screen } = await onceRead("never");
		expect(screen.has("Update balance, Wallet")).toBe(false);
		expect(screen.has("Reopen account, Wallet")).toBe(false);
		expect(screen.has("It's right, Wallet")).toBe(true);
	});

	it("is settled by the person's word that it is right, without a question", async () => {
		discard.mockClear();
		mockAlert.mockClear();
		const screen = await screenOf([wallet]);
		await screen.press("It's right, Wallet");
		expect(discard).toHaveBeenCalledWith("m", "check_balance", "1018");
		expect(mockAlert).not.toHaveBeenCalled();
	});

	it("gives its word on the balance that was drawn, and says so when that is another one by now", async () => {
		let listed = [wallet];
		const screen = await screenOf([], { issues: async () => listed });
		listed = [{ ...wallet, seen: "1000" } as Issue];
		discard.mockClear();
		discard.mockResolvedValueOnce("changed_since");
		world.toast.show.mockClear();
		await screen.press("It's right, Wallet");
		expect(discard.mock.calls).toEqual([["m", "check_balance", "1018"]]);
		expect(said()).toEqual([
			"This was changed since, so it stays as it is now.",
		]);
		expect(screen.has("It's right, Wallet")).toBe(true);
	});

	const older = { id: "m", kind: "older", discarding: "takes_servers" };
	const FIRST = "Settle the other issue with this account first.";

	it("waits for the account's own record, which is listed under the same id", async () => {
		const errors = jest.spyOn(console, "error").mockImplementation();
		const both = [{ ...wallet, discarding: "refused" }, older] as Issue[];
		discard.mockClear();
		const screen = await screenOf(both);
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
		expect(screen.text()).toContain(FIRST);
		expect(screen.has("It's right, Wallet")).toBe(false);
		await screen.press("Discard, A record");
		expect(discard.mock.calls).toEqual([["m", "older"]]);
		expect((await screenOf([wallet])).text()).not.toContain(FIRST);
	});

	it.each([
		["It's right, Wallet", wallet, ["check_balance", "1018"]],
		["Discard, A record", older, ["older"]],
	])(
		"%s names what the person saw, and says nothing when that is not listed any more",
		async (label, shown, kind) => {
			const screen = await screenOf([shown as Issue]);
			discard.mockClear();
			discard.mockResolvedValueOnce("not_listed");
			world.toast.show.mockClear();
			await screen.press(label);
			expect(discard.mock.calls).toEqual([["m", ...kind]]);
			expect(said()).toEqual([]);
		},
	);

	it("lets go of nothing once that would do something else than the person was told", async () => {
		let listed = [older];
		const screen = await screenOf([], { issues: async () => listed });
		discard.mockClear();
		world.toast.show.mockClear();
		listed = [{ ...older, discarding: "gives_up" }];
		await screen.press("Discard, A record");
		expect(discard).not.toHaveBeenCalled();
		expect(said()).toEqual(["This can't be discarded right now."]);
	});

	it("says nothing of a refused change that is not listed any more", async () => {
		const gone = async () => ({
			...{ ok: false, reason: "failed", detail: "not_listed" },
		});
		const screen = await screenOf(only("a"), { retry: gone });
		world.toast.show.mockClear();
		await screen.press("Try again, Coffee");
		expect(said()).toEqual([]);
	});
});
