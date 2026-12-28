import { accountScope } from "@/data/scope";
import {
	type ProtectionLifecycle,
	ProtectionLifecycleContext,
	type TurnResult,
} from "@/protection/lifecycle-context";
import {
	act,
	flush,
	mount,
	type Tree,
	type,
	words,
	world,
} from "../../../../test/harness";
import { RunSheet } from "./RunSheet";
import { protectionRun } from "./run";
import { TurnOnSheet } from "./TurnOnSheet";

jest.mock("@/ui/Sheet", () => require("../../../../test/native").sheetMock);
jest.mock("@/ui/Button", () => require("../../../../test/native").buttonMock);
jest.mock("@/ui/Glyph", () => ({ Glyph: () => null }));
jest.mock("@/ui/LoadingIndicator", () => ({ LoadingIndicator: () => null }));
jest.mock("@/features/feedback/runtime", () => ({
	getErrorLog: () => ({ keepStop: async () => undefined }),
}));
jest.mock("@/crypto/native", () => ({ getPrimitives: jest.fn() }));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
jest.mock("@/protection/key-holder", () => ({
	keyHolderFor: () => ({ unlock: async () => undefined }),
}));
/** The composer, as the sheet opens it. */
const mockComposer = jest.fn();
jest.mock("@/features/entry/EntryComposer", () => ({
	EntryComposer: (props: object) => {
		mockComposer(props);
		return null;
	},
}));

// What stops turning protection on: expenses under a category that is someone
// else's (own-rows.ts). The person files each under one of theirs.

const { announceEntryChange } =
	require("@/features/entry/events") as typeof import("@/features/entry/events");

type Expense = { id: string; categoryId: string | null } & Record<
	string,
	unknown
>;
const interest = (id: string, over: object = {}): Expense => ({
	id,
	kind: "expense",
	title: `Interest ${id}`,
	amount: { minor: 1234, currency: "USD" },
	home: { minor: 1_851_000, currency: "ARS" },
	date: "2026-10-05",
	categoryId: "his",
	...over,
});
let expenses: Map<string, Expense | (() => Promise<never>)>;
let online: boolean;
/** What the server says the account is once a run has ended. */
let protection: "ON" | "OFF";
const get = jest.fn(async ({ id }: { id: string }) => {
	if (!online) throw new TypeError("Network request failed");
	const found = expenses.get(id);
	if (!found) throw Object.assign(new Error("gone"), { status: 404 });
	return typeof found === "function" ? found() : found;
});
const turnOn = jest.fn<
	Promise<TurnResult>,
	Parameters<ProtectionLifecycle["turnOn"]>
>();
const turnOff = jest.fn(turnOn);
const stoppedBy = (...rows: { table: string; id: string }[]): TurnResult => ({
	ok: false,
	reason: "rows_invalid",
	rows,
});
const row = (id: string) => ({ table: "Expense", id });

let accounts = 0;
let scope: string;
beforeEach(() => {
	for (const fn of [get, turnOn, turnOff, mockComposer]) fn.mockClear();
	online = true;
	protection = "OFF";
	expenses = new Map(["a", "b"].map((id) => [id, interest(id)]));
	world.me.id = `stopped${++accounts}`;
	scope = accountScope("https://example.test", world.me.id);
	protectionRun.keepOnly(scope);
	world.api = {
		protection: {},
		platform: { me: async () => ({ id: world.me.id, protection }) },
		expenses: { get },
		categories: {
			list: async () => {
				if (!online) throw new TypeError("Network request failed");
				return {
					items: [
						{ id: "mine", name: "Fees", kind: "EXPENSE", color: "red" },
						{ id: "pay", name: "Salary", kind: "INCOME", color: "red" },
					],
				};
			},
		},
	} as never;
});

const button = (tree: Tree, label: string) =>
	tree.root.findAll(
		(n) => n.props.accessibilityLabel === label && "onPress" in n.props,
	)[0];
const press = async (tree: Tree, label: string) => {
	const onPress = button(tree, label)?.props.onPress as
		| undefined
		| (() => void);
	if (!onPress) throw new Error(`no button ${label}`);
	await act(async () => onPress());
	await flush();
};
/** The rows of the list, by what a screen reader hears. */
const listed = (tree: Tree) =>
	tree.root
		.findAll((n) => /^Interest /.test(String(n.props.accessibilityLabel)))
		.map((n) => String(n.props.accessibilityLabel))
		.filter((label, i, all) => all.indexOf(label) === i);

/** Runs a turn that ends this way, with the password typed for it. */
async function run(result: TurnResult, direction: "on" | "off" = "on") {
	(direction === "on" ? turnOn : turnOff).mockResolvedValueOnce(result);
	protectionRun.show(scope, direction);
	const tree = await mount(
		<ProtectionLifecycleContext.Provider
			value={
				{
					turnOn,
					turnOff,
					unsettled: async () => null,
				} as unknown as ProtectionLifecycle
			}
		>
			<TurnOnSheet
				host="page"
				read={{
					status: "unfinished",
					isRead: true,
					reload: async () => undefined,
					keyMadeAt: undefined,
				}}
			/>
			<RunSheet />
		</ProtectionLifecycleContext.Provider>,
	);
	await confirm(tree, direction);
	return tree;
}
async function confirm(tree: Tree, direction: "on" | "off" = "on") {
	const label = direction === "on" ? "Your new password" : "Your password";
	type(tree, label, "right horse");
	await press(tree, direction === "on" ? "Turn on" : "Turn off");
	await flush();
}
/** The composer saved the expense under this category, or was closed. */
async function save(tree: Tree, id: string, categoryId: string | null) {
	expenses.set(id, interest(id, { categoryId }));
	const { onDone } = (mockComposer.mock.lastCall as unknown[])[0] as {
		onDone: () => void;
	};
	await act(async () => {
		announceEntryChange();
		onDone();
	});
	await flush();
	void tree;
}

it("names each expense with its day and amount, the original first", async () => {
	const tree = await run(stoppedBy(row("a"), row("b")));
	expect(words(tree)).toContain(
		"Pick a category of your own for each expense.",
	);
	expect(listed(tree)).toEqual([
		"Interest a, Oct 5, USD\u00a012.34, ARS\u00a018,510",
		"Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510",
	]);
	expect(button(tree, "Try again")).toBeUndefined();
	expect(button(tree, "Close")).toBeDefined();
});

it("shows an amount already in the home currency alone, not as missing a rate", async () => {
	expenses.set(
		"a",
		interest("a", { amount: { minor: 870_000, currency: "ARS" }, home: null }),
	);
	const tree = await run(stoppedBy(row("a")));
	expect(listed(tree)).toEqual(["Interest a, Oct 5, ARS\u00a08,700"]);
	expect(words(tree)).not.toContain("No rate yet");
});

it("a tap opens that expense, a fixed one leaves the list, and with none left it can be tried again, with the password", async () => {
	const tree = await run(stoppedBy(row("a"), row("b")));
	await press(tree, "Interest a, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	expect(mockComposer.mock.calls.at(-1)?.[0]).toMatchObject({ editId: "a" });
	// Only the composer, no list behind it.
	expect(listed(tree)).toEqual([]);
	await save(tree, "a", "mine");
	expect(listed(tree)).toEqual([
		"Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510",
	]);

	await press(tree, "Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	await save(tree, "b", "his");
	expect(listed(tree)).toHaveLength(1);
	await press(tree, "Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	await save(tree, "b", null);
	expect(listed(tree)).toEqual([]);
	await press(tree, "Try again");
	expect(turnOn).toHaveBeenCalledTimes(1);
	turnOn.mockResolvedValueOnce({ ok: true });
	await confirm(tree);
	expect(turnOn).toHaveBeenCalledTimes(2);
});

it("a part of a spread expense named alone opens its parent", async () => {
	const tree = await run(stoppedBy(row("a p")));
	await press(tree, "Interest a, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	expect(get).toHaveBeenCalledWith({ id: "a" });
	expect(mockComposer.mock.calls.at(-1)?.[0]).toMatchObject({ editId: "p" });
});

it("Undo brings the expense back to the list", async () => {
	const tree = await run(stoppedBy(row("a")));
	await press(tree, "Interest a, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	await save(tree, "a", "mine");
	expect(button(tree, "Try again")).toBeDefined();
	expenses.set("a", interest("a"));
	await act(async () => announceEntryChange());
	await flush();
	expect(listed(tree)).toHaveLength(1);
	expect(button(tree, "Try again")).toBeUndefined();
});

it.each([
	["is gone", { status: 404 }],
	["cannot be read", { status: 500 }],
])("one that %s keeps none of the others from showing", async (_how, error) => {
	expenses.set("a", async () => Promise.reject(error));
	const tree = await run(stoppedBy(row("a"), row("b")));
	expect(listed(tree)).toEqual([
		"Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510",
	]);
	expect(words(tree)).not.toContain("Can't reach the server.");
	expect(button(tree, "Close")).toBeDefined();
});

it("says that the phone is offline, and reads them again when asked", async () => {
	online = false;
	const tree = await run(stoppedBy(row("a")));
	expect(words(tree)).toContain("Can't reach the server.");
	expect(turnOn).toHaveBeenCalledTimes(1);
	online = true;
	await press(tree, "Try again");
	expect(listed(tree)).toHaveLength(1);
	expect(words(tree)).not.toContain("Can't reach the server.");
	expect(turnOn).toHaveBeenCalledTimes(1);
});

it("what is no expense gets the plain line, beside the expenses and alone", async () => {
	const other = { table: "EnvelopeCategory", id: "x y" };
	const LINE = "The server can't store one of your entries as it is.";
	const both = await run(stoppedBy(row("a"), other));
	expect(words(both)).toContain(LINE);
	expect(listed(both)).toHaveLength(1);
	expect(button(both, "Close")).toBeDefined();
	await press(both, "Close");
	const alone = await run(stoppedBy(other));
	expect(words(alone)).toContain(LINE);
	expect(button(alone, "Close")).toBeDefined();
	expect(button(alone, "Try again")).toBeUndefined();
	expect(get).toHaveBeenCalledTimes(1);
});

it("says that some are left only when a later run names more", async () => {
	const tree = await run(stoppedBy(row("a")));
	expect(words(tree)).not.toContain("Some are left.");
	await press(tree, "Interest a, Oct 5, USD\u00a012.34, ARS\u00a018,510");
	await save(tree, "a", "mine");
	await press(tree, "Try again");
	turnOn.mockResolvedValueOnce(stoppedBy(row("b")));
	await confirm(tree);
	expect(words(tree)).toContain("Some are left.");
	expect(listed(tree)).toEqual([
		"Interest b, Oct 5, USD\u00a012.34, ARS\u00a018,510",
	]);
});

it("turning off opens nothing: the rows are the vault's, not the server's", async () => {
	protection = "ON";
	const tree = await run(stoppedBy(row("a")), "off");
	expect(listed(tree)).toEqual([]);
	expect(get).not.toHaveBeenCalled();
	expect(button(tree, "Close")).toBeDefined();
});
