import type { RetrospendClient } from "@retrospend/api-client";
import type { ReactElement } from "react";
import { Dimensions, ScrollView } from "react-native";
import { TEST_IDS } from "@/lib/testIds";
import {
	act,
	lastToast,
	mount,
	press,
	pressAsync,
	renderHook,
	type Tree,
	type,
	words,
	world,
} from "../../../test/harness";
import { keyedServer } from "../../../test/keyedServer";
import { AssignForm } from "../budget/AssignForm";
import { CoverForm } from "../budget/CoverForm";
import { ForgiveForm } from "../budget/ForgiveForm";
import { LimitForm } from "../budget/LimitForm";
import { MoveForm } from "../budget/MoveForm";
import { PayDebtSheet } from "../budget/PayDebtSheet";
import { RuleAddForm } from "../budget/RuleAddForm";
import type { BudgetEnvelope, BudgetMonth } from "../budget/source";
import { WealthMoveSheet } from "../budget/WealthMoveSheet";
import { subscribeEntryChanges } from "../entry/events";
import { RecurringComposer } from "../recurring/RecurringComposer";
import { SettleSheet } from "../settle/SettleSheet";
import { useSettle } from "../settle/useSettle";
import type { Account } from "../wealth/source";
import { UpdateBalanceSheet } from "../wealth/UpdateBalanceSheet";
import { useMoneyWrite } from "./useMoneyWrite";
import { useSentWrite } from "./useSentWrite";
import { useWriteIds } from "./writeKeys";

// A save that gets no answer, on every sheet that writes an amount: 500 is
// sent, nobody hears how it ended, and 5000 is typed instead. Only one of them
// may ever be stored, and the toast says which one. ARS book.
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);
interface FrameProps {
	header?: unknown;
	head?: unknown;
	title?: unknown;
	amount: unknown;
	preview?: unknown;
	panels?: unknown;
	children?: unknown;
	note?: string | null;
	add: { label: string; off: boolean; busy: boolean; onPress: () => void };
	keypad: { onChange: (text: string) => void };
}
const mockFrame = { props: {} as FrameProps };
const mockFrameOf = (props: FrameProps) => {
	const { Pressable } = require("react-native");
	const { BarNote } = require("@/ui/BarNote");
	mockFrame.props = props;
	const isOff = props.add.off || props.add.busy;
	return (
		<>
			{props.header as never}
			{props.title as never}
			{props.amount as never}
			{props.preview as never}
			{props.panels as never}
			{props.children as never}
			<BarNote text={props.note} />
			<Pressable
				accessibilityLabel={props.add.label}
				accessibilityState={{ disabled: isOff }}
				onPress={isOff ? undefined : props.add.onPress}
			/>
		</>
	);
};
jest.mock("@/features/entry/ComposerFrame", () => ({
	SYSTEM_PAD_SCALE: 1.5,
	COMPACT_HEIGHT: 1,
	ComposerFrame: (props: FrameProps) => mockFrameOf(props),
}));
jest.mock("./KeypadForm", () => ({
	KeypadForm: (props: FrameProps) => mockFrameOf(props),
}));
jest.mock("@/features/entry/AmountEntry", () => ({
	AmountEntry: ({ below = null }: { below?: unknown }) => below,
}));
// The faces need a server connection.
jest.mock("../settle/SettleHead", () => ({ SettleHead: () => null }));
jest.mock("@/ui/CategoryPickerSheet", () => ({
	CategoryPickerSheet: (props: {
		categories: { id: string; name: string }[];
		onChange: (id: string) => void;
	}) => {
		const { Pressable } = require("react-native");
		return props.categories.map((c) => (
			<Pressable
				accessibilityLabel={`Pick ${c.name}`}
				key={c.id}
				onPress={() => props.onChange(c.id)}
			/>
		));
	},
}));
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => null,
	deviceFlagOn: () => false,
}));

const ars = (minor: number) => ({ minor, currency: "ARS" });
const food = {
	id: "e-food",
	name: "Food",
	assigned: ars(0),
	left: ars(90_000_000),
	status: "NO_TARGET",
	target: null,
} as unknown as BudgetEnvelope;
const data = {
	book: { currency: "ARS", style: "EVERY_DOLLAR", defaultEnvelopeId: "e-else" },
	month: { key: 202610, state: "OPEN" },
	toAssign: { poolName: "TO_ASSIGN", amount: ars(90_000_000) },
	groups: [{ id: "g1", name: "Spending", envelopes: [food] }],
} as unknown as BudgetMonth;
const account = (id: string, name: string, type: string, inBudget: boolean) =>
	({
		id,
		name,
		type,
		currency: "ARS",
		balance: ars(100_000),
		value: ars(100_000),
		inBudget,
		rateType: null,
		closedAt: null,
		updatedAt: "2026-10-01T00:00:00.000Z",
	}) as unknown as Account;
const savings = account("a-save", "Savings", "CASH", false);
const ana = {
	name: "Ana",
	participant: { type: "shadow", id: "p-ana" },
	lines: [{ amount: ars(90_000_000) }],
};
/** Something changes, so Save comes on. */
const dry = {
	changes: [
		{ id: "netWorth", currency: "ARS", before: ars(0), after: ars(100) },
	],
	unchanged: [],
	unavailable: [],
	detail: {
		kind: "x",
		result: {
			before: ars(0),
			after: ars(100),
			envelopes: [{ id: "e-food", before: ars(0), after: ars(100) }],
		},
	},
};
const reads = {
	"accounts.list": {
		accounts: [savings, account("a-card", "Card", "LIABILITY_LOAN", false)],
	},
	"budget.interestEstimate": { interest: null, suggested: null },
	"budget.coverSources": {
		need: ars(0),
		suggested: { from: null },
		sources: [{ from: null, available: ars(90_000_000), dueDate: null }],
	},
	"platform.serverInfo": { features: {} },
};

type Close = { onClose: () => void; onDone: () => void };
interface Sheet {
	name: string;
	submit: string;
	open: (props: Close) => ReactElement;
	/** The amount as the write sends it. */
	amountOf: (input: Record<string, unknown>) => unknown;
	/** What else has to be typed. */
	fill?: (tree: Tree) => void;
	/** Types with keys of its own, instead of into the frame. */
	hasKeys?: boolean;
}

const amount = (input: Record<string, unknown>) => input.amount;
const inBudget = { data, envelope: food, month: 202610 };
const SHEETS: Sheet[] = [
	{
		name: "Assign",
		submit: "Assign",
		open: (p) => <AssignForm {...inBudget} {...p} />,
		amountOf: (i) => (i.items as { amount: string }[])[0]?.amount,
		hasKeys: true,
	},
	{
		name: "Move money",
		submit: "Move",
		open: (p) => <MoveForm {...inBudget} {...p} />,
		amountOf: (i) => i.amount ?? (i.items as { amount: string }[])[0]?.amount,
	},
	{
		name: "Cover",
		submit: "Cover",
		open: (p) => <CoverForm {...inBudget} {...p} />,
		amountOf: amount,
		hasKeys: true,
	},
	{
		name: "Limit",
		submit: "Save limit",
		open: (p) => <LimitForm {...inBudget} {...p} />,
		amountOf: amount,
		hasKeys: true,
	},
	{
		name: "Pay debt",
		submit: "Pay",
		open: (p) => <PayDebtSheet {...p} data={data} visible />,
		amountOf: (i) => i.principal ?? i.amount,
		hasKeys: true,
	},
	{
		name: "Forgive",
		submit: "Forgive",
		open: (p) => <ForgiveForm {...p} data={data} person={ana as never} />,
		amountOf: amount,
		hasKeys: true,
	},
	{
		name: "Move to Wealth",
		submit: "Move",
		open: (p) => <WealthMoveSheet {...p} data={data} direction="to" visible />,
		amountOf: (i) => i.fromAmount,
	},
	{
		name: "Add recurring",
		submit: "Add",
		open: (p) => (
			<RecurringComposer {...p} catalog={{ categories: [] } as never} />
		),
		amountOf: amount,
		fill: (tree) => type(tree, "Name", "Rent"),
	},
	{
		name: "Update balance",
		submit: "Update",
		open: (p) => (
			<UpdateBalanceSheet
				{...p}
				account={savings}
				catalog={[]}
				home="ARS"
				visible
			/>
		),
		amountOf: (i) => i.balance,
	},
	{
		name: "New rule",
		submit: "Add rule",
		open: (p) => (
			<RuleAddForm data={data} onAdded={p.onDone} onClose={p.onClose} />
		),
		amountOf: (i) => (i.action as { amount: string }).amount,
		fill: (tree) => {
			type(tree, "Name", "Rent");
			press(tree, "Amount");
			press(tree, "Pick Food");
		},
		hasKeys: true,
	},
];

beforeEach(() => {
	jest.useFakeTimers();
	const now = Dimensions.get("window");
	Dimensions.set({
		window: { ...now, fontScale: 1 },
		screen: { ...now, fontScale: 1 },
	});
});
afterEach(() => jest.useRealTimers());

const pass = (ms: number) =>
	act(async () => {
		await jest.advanceTimersByTimeAsync(ms);
	});

// Client ids keep counting: a confirmed write's key is spent for the whole run.
let count = 0;

/** Types an amount over the digits that are there. */
async function enter(sheet: Sheet, tree: Tree, was: string, digits: string) {
	if (sheet.hasKeys) for (const d of digits.slice(was.length)) press(tree, d);
	else act(() => mockFrame.props.keypad.onChange(digits));
	await pass(400);
}
const amountsOf = (sheet: Sheet, server: ReturnType<typeof keyedServer>) =>
	server.stored.map(({ input }) => Number(sheet.amountOf(input)));
async function openSheet(sheet: Sheet) {
	world.nextId = () =>
		`00000000-0000-4000-8000-${String(++count).padStart(12, "0")}`;
	const server = keyedServer({
		dry,
		reads,
		answers: { "recurring.create": { id: "tpl-1", title: "Rent" } },
	});
	world.api = server.api;
	const onClose = jest.fn();
	const tree = await mount(sheet.open({ onClose, onDone: jest.fn() }));
	await pass(0);
	sheet.fill?.(tree);
	return { server, tree, onClose };
}
/** What stands above the button, a line for each note. */
const saidIn = (tree: Tree) =>
	tree.root
		.findAll(
			(n) => n.type === ScrollView && n.props.testID === TEST_IDS.sheet.note,
		)
		.map((note) => words({ ...tree, root: note }));
const UNSURE = "Couldn't tell if this was saved";
const EARLIER = "What you changed after that wasn't saved.";

describe.each(SHEETS)("a save with no answer: $name", (sheet) => {
	const open = () => openSheet(sheet);
	const amounts = (server: ReturnType<typeof keyedServer>) =>
		amountsOf(sheet, server);

	it("finds the first amount and ends on it", async () => {
		const { server, tree, onClose } = await open();
		await enter(sheet, tree, "", "500");
		server.next = "lost";
		await pressAsync(tree, sheet.submit);
		await pass(0);
		expect(amounts(server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
		expect(lastToast().undo).toBeTruthy();
		expect(lastToast().message).not.toContain(EARLIER);
	});

	it("never stores a corrected amount beside a first one that arrives late", async () => {
		const { server, tree, onClose } = await open();
		await enter(sheet, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, sheet.submit);
		expect(words(tree)).toContain(UNSURE);
		// Nothing arrives while it is looked for: it is said to have failed.
		await pass(8_000);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).not.toContain(UNSURE);
		await enter(sheet, tree, "500", "5000");
		server.arrive();
		await pressAsync(tree, sheet.submit);
		await pass(8_000);
		expect(amounts(server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toContain(EARLIER);
	});

	it("says how it went above the button, and nowhere in the form", async () => {
		const { server, tree } = await open();
		await enter(sheet, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, sheet.submit);
		expect(saidIn(tree)).toEqual([expect.stringContaining(UNSURE)]);
		expect(words(tree).split(UNSURE)).toHaveLength(2);
		// It never came: it failed, and that is said in the same place.
		await pass(8_000);
		const [failed, ...more] = saidIn(tree);
		expect(more).toEqual([]);
		expect(failed).toMatch(/^Couldn't /);
		expect(words(tree).split(String(failed))).toHaveLength(2);
	});

	it("ends on a first amount that landed before the corrected one was typed", async () => {
		const { server, tree, onClose } = await open();
		await enter(sheet, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, sheet.submit);
		await pass(8_000);
		server.arrive();
		await enter(sheet, tree, "500", "5000");
		// Some dry runs are refused by then, others only the write itself.
		if (onClose.mock.calls.length === 0) await pressAsync(tree, sheet.submit);
		await pass(0);
		expect(amounts(server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toContain(EARLIER);
	});

	it("refuses a first amount that arrives after the corrected one", async () => {
		const { server, tree, onClose } = await open();
		await enter(sheet, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, sheet.submit);
		await pass(8_000);
		await enter(sheet, tree, "500", "5000");
		await pressAsync(tree, sheet.submit);
		server.arrive();
		await pass(0);
		expect(amounts(server)).toEqual([5000]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(lastToast().message).not.toContain(EARLIER);
	});

	it.each([
		{ how: "looked for", next: "lost" as const },
		{ how: "saved again", next: "late" as const },
	])(
		"ends without an Undo on one the server kept no answer of, $how",
		async ({ next }) => {
			const { server, tree, onClose } = await open();
			server.keepsNoAnswer = true;
			await enter(sheet, tree, "", "500");
			server.next = next;
			await pressAsync(tree, sheet.submit);
			await pass(8_000);
			if (next === "late") {
				expect(onClose).not.toHaveBeenCalled();
				server.arrive();
				await pressAsync(tree, sheet.submit);
				await pass(0);
			}
			expect(amounts(server)).toEqual([500]);
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(world.toast.show).toHaveBeenCalledTimes(1);
			expect(lastToast().message).not.toContain(EARLIER);
			// A rule is taken back by its own id, whatever the server answered.
			if (sheet.name !== "New rule") {
				expect(lastToast().message).toBe("Saved");
				expect(lastToast().undo).toBeUndefined();
			}
		},
	);

	it("asks nothing after a save that got its answer", async () => {
		const { server, tree, onClose } = await open();
		await enter(sheet, tree, "", "500");
		await pressAsync(tree, sheet.submit);
		expect(amounts(server)).toEqual([500]);
		expect(server.asked).toBe(0);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
	});
});

const byName = (name: string) => {
	const sheet = SHEETS.find((one) => one.name === name);
	if (!sheet) throw new Error(`no sheet: ${name}`);
	return sheet;
};

describe("while nobody can tell", () => {
	const assign = byName("Assign");

	it("sends no other amount with no connection, and Save asks once more", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "lost";
		server.goOffline = true;
		await pressAsync(tree, assign.submit);
		await pass(8_000);
		expect(words(tree)).toContain("checking needs a connection");
		await enter(assign, tree, "500", "5000");
		await pressAsync(tree, assign.submit);
		expect(amountsOf(assign, server)).toEqual([500]);
		server.isOffline = false;
		await pressAsync(tree, assign.submit);
		await pass(0);
		expect(server.sent).toBe(1);
		expect(amountsOf(assign, server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(lastToast().message.replaceAll("\u00a0", " ")).toBe(
			`Assigned ARS 500 to Food. ${EARLIER}`,
		);
	});

	it.each(["Assign", "Update balance", "New rule"])(
		"%s: with the server back, the first Save sends it once under the same key",
		async (name) => {
			const sheet = byName(name);
			const { server, tree, onClose } = await openSheet(sheet);
			await enter(sheet, tree, "", "500");
			server.next = "late";
			await pressAsync(tree, sheet.submit);
			server.isOffline = true;
			await pass(8_000);
			expect(words(tree)).toContain("checking needs a connection");
			// Still away: asked about, and nothing sent.
			await pressAsync(tree, sheet.submit);
			await pass(8_000);
			expect(server.sent).toBe(1);
			server.isOffline = false;
			await pressAsync(tree, sheet.submit);
			await pass(0);
			// The first one arrives after all, and is refused by its key.
			server.arrive();
			await pass(8_000);
			expect(server.sent).toBe(2);
			expect(amountsOf(sheet, server)).toEqual([500]);
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(world.toast.show).toHaveBeenCalledTimes(1);
			expect(lastToast().message).not.toContain(EARLIER);
		},
	);

	it("sends nothing when the form is changed while Save asks", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		server.isOffline = true;
		await pass(8_000);
		server.isOffline = false;
		server.askTakes = 3_000;
		await pressAsync(tree, assign.submit);
		await enter(assign, tree, "500", "5000");
		await pass(8_000);
		expect(server.sent).toBe(1);
		expect(amountsOf(assign, server)).toEqual([]);
		expect(onClose).not.toHaveBeenCalled();
		// What is typed now goes by its own press, and is the one that is stored.
		// The dry run of what is typed now.
		await pass(1_000);
		await pressAsync(tree, assign.submit);
		await pass(8_000);
		expect(amountsOf(assign, server)).toEqual([5000]);
	});

	it("stays in doubt when the form is changed and the question gets no answer", async () => {
		const { server, tree } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		server.isOffline = true;
		await pass(8_000);
		server.askTakes = 3_000;
		await pressAsync(tree, assign.submit);
		await enter(assign, tree, "500", "5000");
		await pass(8_000);
		expect(server.sent).toBe(1);
		expect(words(tree)).toContain("checking needs a connection");
	});

	it("a sheet closed while Save asks opens with Save live", async () => {
		const server = keyedServer({ dry, answers: {} });
		world.api = server.api;
		const onFailed = jest.fn();
		const { result, rerender } = await renderHook(
			(visible: boolean) =>
				useSentWrite({ api: world.api, visible, typed: "500", onFailed }),
			true as boolean,
		);
		const send = () =>
			act(async () => {
				void result.current.send("k-closed", async (client) =>
					client?.budget.assign({ amount: "500" } as never, {
						context: { idempotencyKey: "k-closed" },
					}),
				);
			});
		server.next = "late";
		server.isOffline = false;
		await send();
		server.isOffline = true;
		await pass(8_000);
		expect(result.current.unsure).toBe("waiting");
		server.isOffline = false;
		server.askTakes = 20_000;
		await send();
		await rerender(false);
		await pass(30_000);
		await rerender(true);
		expect(result.current.unsure).toBeNull();
		expect(result.current.isAsking()).toBe(false);
	});

	it("a write that fails after its sheet closed is not asked about on it", async () => {
		const onFailed = jest.fn();
		const server = keyedServer({ dry });
		world.api = server.api;
		const { result, rerender } = await renderHook(
			(visible: boolean) =>
				useSentWrite({ api: world.api, visible, typed: "500", onFailed }),
			true as boolean,
		);
		server.next = "late";
		let release = () => {};
		const gate = new Promise<void>((done) => {
			release = done;
		});
		await act(async () => {
			void result.current.send("k-gone", async (client) => {
				await gate;
				return client?.budget.assign({ amount: "500" } as never, {
					context: { idempotencyKey: "k-gone" },
				});
			});
		});
		await rerender(false);
		await act(async () => release());
		await rerender(true);
		await pass(30_000);
		expect(result.current.unsure).toBeNull();
		// Nothing of it is this opening's: Save waits for its own dry run.
		expect(result.current.canAsk).toBe(false);
		expect(onFailed).not.toHaveBeenCalled();
	});

	it("waits for a write the server is still busy with", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "busy";
		await pressAsync(tree, assign.submit);
		await pass(3_000);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).toContain(UNSURE);
		server.arrive();
		await pass(1_000);
		expect(amountsOf(assign, server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("a server that does not know the question keeps it to one", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		server.isOld = true;
		await enter(assign, tree, "", "500");
		server.next = "lost";
		await pressAsync(tree, assign.submit);
		await pass(0);
		expect(amountsOf(assign, server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("looks for it whatever the dry run is refused for, and once for each", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		await pass(8_000);
		const asked = server.asked;
		// It may be what the first amount left behind, and here it is not.
		server.refuses = {
			status: 400,
			code: "bad_request",
			reason: "budget_over_cap",
		};
		await enter(assign, tree, "500", "5000");
		await pass(60_000);
		expect(server.asked).toBe(asked + 1);
		expect(words(tree)).not.toContain(UNSURE);
		expect(onClose).not.toHaveBeenCalled();
		server.arrive();
		await enter(assign, tree, "5000", "50000");
		expect(amountsOf(assign, server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toContain(EARLIER);
	});

	it("says it once on a slow line, however often it is asked and sent", async () => {
		const move = byName("Move money");
		const { server, tree, onClose } = await openSheet(move);
		await enter(move, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, move.submit);
		await pass(8_000);
		server.arrive();
		server.askTakes = 3_000;
		// Each of these is refused, and asks; then Save sends the 500 once more.
		await enter(move, tree, "500", "5000");
		await enter(move, tree, "5000", "500");
		await pressAsync(tree, move.submit);
		await pass(8_000);
		expect(amountsOf(move, server)).toEqual([500]);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("asks nothing for a refused dry run when no save is in doubt", async () => {
		const { server, tree } = await openSheet(assign);
		server.refuses = { status: 400, code: "bad_request" };
		await enter(assign, tree, "", "500");
		expect(server.asked).toBe(0);
	});

	it("asks nothing for a dry run the server was too busy for", async () => {
		const { server, tree } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		await pass(8_000);
		const asked = server.asked;
		server.refuses = { status: 503, code: "preview_busy" };
		await enter(assign, tree, "500", "5000");
		await pass(10_000);
		expect(server.asked).toBe(asked);
	});

	it("a refused dry run that cannot be asked about leaves it in doubt", async () => {
		const { server, tree, onClose } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		await pass(8_000);
		server.arrive();
		// The dry run is answered, and then the connection goes.
		server.isOffline = true;
		await enter(assign, tree, "500", "5000");
		await pass(8_000);
		expect(words(tree)).toContain("checking needs a connection");
		expect(words(tree)).not.toContain("This cannot be done as it is");
		server.isOffline = false;
		await pressAsync(tree, assign.submit);
		await pass(0);
		expect(amountsOf(assign, server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("reads the screens again when the sheet is left", async () => {
		const heard = jest.fn();
		const stop = subscribeEntryChanges(heard);
		const { server, tree } = await openSheet(assign);
		await enter(assign, tree, "", "500");
		server.next = "late";
		await pressAsync(tree, assign.submit);
		expect(heard).not.toHaveBeenCalled();
		act(() => tree.unmount());
		expect(heard).toHaveBeenCalledTimes(1);
		await pass(20_000);
		expect(world.toast.show).not.toHaveBeenCalled();
		stop();
	});
});

it.each([
	["it is stored, and found", "lost"],
	["it is not there, and has failed", "late"],
] as const)(
	"a save lost while a refused dry run is asked about is looked for too: %s",
	async (_, end) => {
		const { server } = await openSheet(byName("Assign"));
		const onFailed = jest.fn();
		const { result } = await renderHook(() =>
			useSentWrite({ api: server.api, typed: "5000", onFailed }),
		);
		const found: string[] = [];
		const save = (amount: string, ready = Promise.resolve()) =>
			result.current
				.send("one key", async (client) => {
					await ready;
					return (client as RetrospendClient).budget.assign(
						{ amount } as never,
						{ context: { idempotencyKey: "one key" } },
					);
				})
				.then(async (sent) => {
					if (sent && "later" in sent) {
						await sent.later;
						found.push(amount);
					}
				});
		server.next = "late";
		await act(async () => void save("500"));
		await pass(8_000);
		expect(onFailed).toHaveBeenCalledTimes(1);

		server.askTakes = 3_000;
		let lose = () => {};
		const onItsWay = new Promise<void>((done) => {
			lose = done;
		});
		await act(async () => {
			void save("5000", onItsWay);
			void result.current.isOwnRefusal(
				Object.assign(new Error(), { status: 400, code: "bad_request" }),
			);
		});
		server.next = end;
		await act(async () => lose());
		// Three rounds of two questions, three seconds each, on a slow line.
		await pass(30_000);
		expect(found).toEqual(end === "lost" ? ["5000"] : []);
		expect(onFailed).toHaveBeenCalledTimes(end === "lost" ? 1 : 2);
		expect(result.current.unsure).toBeNull();
	},
);

it("a write that was found is over: the next one in the same sheet has another key", async () => {
	const { server } = await openSheet(byName("Assign"));
	const { result } = await renderHook(() => {
		const key = useWriteIds("one opening").idFor("write");
		const flow = useMoneyWrite({
			input: { amount: "500" },
			idempotencyKey: key,
			api: server.api,
			preview: async () => dry,
			write: (input, idempotencyKey, client) =>
				(client as RetrospendClient).budget.assign(input as never, {
					context: { idempotencyKey },
				}),
		});
		return { key, flow };
	});
	const first = result.current.key;
	server.next = "lost";
	await act(async () => {
		await result.current.flow.commit();
	});
	await act(async () => {
		await result.current.flow.commit();
	});
	expect(server.stored).toHaveLength(2);
	expect(result.current.key).not.toBe(first);
});

it("money moved in and money counted are one write", async () => {
	const sheet: Sheet = {
		...byName("Move to Wealth"),
		open: (p) => (
			<WealthMoveSheet {...p} data={data} direction="from" visible />
		),
		submit: "Move in",
	};
	const { server, tree } = await openSheet(sheet);
	await enter(sheet, tree, "", "500");
	server.next = "late";
	await pressAsync(tree, sheet.submit);
	await pass(8_000);
	press(tree, "No, just count it");
	await pass(400);
	server.arrive();
	await pressAsync(tree, sheet.submit);
	await pass(8_000);
	expect(server.stored.map(({ route }) => route)).toEqual(["transfers.create"]);
});

describe("a payment that got no answer", () => {
	async function openSettle(owed?: number) {
		world.nextId = () =>
			`00000000-0000-4000-8000-${String(++count).padStart(12, "0")}`;
		const server = keyedServer({
			dry,
			reads: { "people.settle": { ...settleContext } },
			answers: { "payments.record": { status: "CONFIRMED" } },
			owed,
		});
		world.api = server.api;
		const { result } = await renderHook(() =>
			useSettle({ type: "shadow", id: "p-ana" }, true),
		);
		await pass(0);
		const pick = async (minor: number) => {
			act(() => result.current.setChoice({ kind: "custom", minor }));
			await pass(0);
		};
		return { server, result, pick };
	}
	const settleContext = {
		direction: "incoming",
		currency: "ARS",
		today: "2026-10-05",
		everything: ars(90_000_000),
		parts: [],
		unpriced: [],
		lines: [],
	};

	it("is recorded by the first Record once the server is back", async () => {
		const { server, result, pick } = await openSettle();
		await pick(50_000);
		server.next = "late";
		const ends: unknown[] = [];
		const record = () =>
			act(async () => {
				void result.current.record().then((end) => ends.push(end));
			});
		await record();
		server.isOffline = true;
		await pass(8_000);
		expect(result.current.unsure).toBe("waiting");
		server.isOffline = false;
		await record();
		await pass(0);
		expect(server.sent).toBe(2);
		expect(server.stored).toHaveLength(1);
		expect(ends.filter(Boolean)).toEqual([
			{ status: "CONFIRMED", undoToken: "undo-1" },
		]);
		expect(result.current.unsure).toBeNull();
	});

	it("is never recorded beside a corrected one", async () => {
		const { server, result, pick } = await openSettle();
		await pick(50_000);
		server.next = "late";
		const ends: unknown[] = [];
		const record = () =>
			act(async () => {
				void result.current.record().then((end) => ends.push(end));
			});
		await record();
		expect(result.current.unsure).toBe("checking");
		await pass(8_000);
		expect(result.current.recordFailed).toBe("error");
		await pick(500_000);
		server.arrive();
		await record();
		await pass(8_000);
		expect(server.stored.map(({ input }) => Number(input.amount))).toEqual([
			500,
		]);
		expect(ends.filter(Boolean)).toEqual([
			{ status: "CONFIRMED", undoToken: "undo-1" },
		]);
		expect(result.current.wordsOf("Payment recorded")).toContain(EARLIER);
	});

	it("says how it went above the button, and nowhere in the form", async () => {
		const { server } = await openSettle();
		const tree = await mount(
			<SettleSheet
				onClose={jest.fn()}
				onDone={jest.fn()}
				person={{ type: "shadow", id: "p-ana", name: "Ana" } as never}
				visible
			/>,
		);
		await pass(0);
		expect(saidIn(tree)).toEqual([]);
		server.next = "late";
		await pressAsync(tree, "Record");
		expect(saidIn(tree)).toEqual([expect.stringContaining(UNSURE)]);
		expect(words(tree).split(UNSURE)).toHaveLength(2);
		await pass(8_000);
		expect(saidIn(tree)).toEqual([expect.stringMatching(/^Couldn't /)]);
	});

	// Ana owes 1,000. The server holds an amount against that before it looks at
	// the id, so each of these is refused in words of its own.
	it.each([
		{ first: 600, next: 300, why: "its id is taken" },
		{ first: 600, next: 700, why: "it is more than is left" },
		{ first: 1_000, next: 500, why: "nothing is left" },
	])("is found when the next one is refused because $why", async (paid) => {
		const { server, result, pick } = await openSettle(1_000);
		await pick(paid.first * 100);
		server.next = "late";
		const ends: unknown[] = [];
		await act(async () => {
			void result.current.record().then((end) => ends.push(end));
		});
		await pass(8_000);
		expect(ends).toEqual([]);
		server.arrive();
		await pick(paid.next * 100);
		expect(ends).toEqual([{ status: "CONFIRMED", undoToken: "undo-1" }]);
		expect(result.current.wordsOf("Payment recorded")).toContain(EARLIER);
		expect(result.current.overpaid).toBe(false);
		expect(result.current.previewFailed).toBe(false);
		expect(server.stored).toHaveLength(1);
	});

	it("ends without an Undo when the server kept no answer of it", async () => {
		const { server, result, pick } = await openSettle();
		server.keepsNoAnswer = true;
		await pick(50_000);
		server.next = "lost";
		let end: unknown;
		await act(async () => {
			end = await result.current.record();
		});
		expect(end).toEqual({ status: null, undoToken: null });
	});

	it("says more than is owed when it was never stored", async () => {
		const { server, result, pick } = await openSettle(1_000);
		await pick(60_000);
		server.next = "late";
		await act(async () => void result.current.record());
		await pass(8_000);
		await pick(120_000);
		expect(result.current.overpaid).toBe(true);
	});
});
