import type { ReactElement } from "react";
import { Dimensions } from "react-native";
import {
	act,
	disabled,
	find,
	lastToast,
	mount,
	press,
	pressAsync,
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
import type { BudgetEnvelope, BudgetMonth } from "../budget/source";
import { WealthMoveSheet } from "../budget/WealthMoveSheet";
import { RecurringComposer } from "../recurring/RecurringComposer";
import type { Account } from "../wealth/source";
import { UpdateBalanceSheet } from "../wealth/UpdateBalanceSheet";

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
	add: { label: string; off: boolean; busy: boolean; onPress: () => void };
	keypad: { onChange: (text: string) => void };
}
const mockFrame = { props: {} as FrameProps };
const mockFrameOf = (props: FrameProps) => {
	const { Pressable } = require("react-native");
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
		amountOf: (i) =>
			i.amount ?? (i.items as { amount: string }[])[0]?.amount,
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
		open: (p) => (
			<WealthMoveSheet {...p} data={data} direction="to" visible />
		),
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

describe.each(SHEETS)("a save with no answer: $name", (sheet) => {
	async function open() {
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
	async function enter(tree: Tree, was: string, digits: string) {
		if (sheet.hasKeys)
			for (const d of digits.slice(was.length)) press(tree, d);
		else act(() => mockFrame.props.keypad.onChange(digits));
		await pass(400);
	}
	const amounts = (server: ReturnType<typeof keyedServer>) =>
		server.stored.map(({ input }) => Number(sheet.amountOf(input)));

	it("finds the first amount and ends on it", async () => {
		const { server, tree, onClose } = await open();
		await enter(tree, "", "500");
		server.next = "lost";
		await pressAsync(tree, sheet.submit);
		await pass(0);
		expect(amounts(server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
		expect(lastToast().undo).toBeTruthy();
	});

	it("never stores a corrected amount beside a first one that arrives late", async () => {
		const { server, tree, onClose } = await open();
		await enter(tree, "", "500");
		server.next = "late";
		await pressAsync(tree, sheet.submit);
		// Nothing arrives while it is looked for: it is said to have failed.
		await pass(8_000);
		expect(onClose).not.toHaveBeenCalled();
		await enter(tree, "500", "5000");
		server.arrive();
		await pressAsync(tree, sheet.submit);
		await pass(8_000);
		expect(amounts(server)).toEqual([500]);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).toHaveBeenCalledTimes(1);
	});
});
