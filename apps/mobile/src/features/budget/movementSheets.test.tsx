import type { MovementAnswer, MovementOp } from "@retrospend/engine/device";
import { forgetUndoTokens } from "@/features/entry/send";
import { forgetSent } from "@/features/entry/sentRetain";
import {
	act,
	disabled,
	lastToast,
	mount,
	press,
	pressAsync,
	pressStarting,
	type Tree,
	wait,
	words,
	world,
} from "../../../test/harness";
import {
	ars,
	booked,
	FOOD,
	type MovementKitOptions,
	movementKit,
	RENT,
	result,
} from "../../../test/movementKit";
import { AssignForm } from "./AssignForm";
import { CoverForm } from "./CoverForm";
import { MoveForm } from "./MoveForm";
import type { BudgetEnvelope, BudgetMonth } from "./source";

// The three envelope sheets that move money (Assign, Move money, Cover) with
// real presses, under the two switches (the dev flag and the server's
// budgetMoves): both on, the dry run is the device's and Save queues the
// movement through the outbox; either off, every call is the v1 call it
// always was. What the device refuses or cannot book yet is said in the sheet,
// which stays open with the draft and never writes online. ARS book, minor
// units; the expected figures are hand-derived from the scripted answers.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);
interface FrameProps {
	amount: unknown;
	panels: unknown;
	add: { label: string; off: boolean; onPress: () => void };
	keypad: { onChange: (text: string) => void };
}
const mockFrame = { props: {} as FrameProps };
jest.mock("@/features/entry/ComposerFrame", () => {
	const { Pressable } = require("react-native");
	return {
		SYSTEM_PAD_SCALE: 1.5,
		ComposerFrame: (props: FrameProps) => {
			mockFrame.props = props;
			return (
				<>
					{props.amount}
					{props.panels}
					<Pressable
						accessibilityLabel={props.add.label}
						accessibilityState={{ disabled: props.add.off }}
						onPress={props.add.off ? undefined : props.add.onPress}
					/>
				</>
			);
		},
	};
});
// The amount block shows what is under the figure: the preview line and the cap.
jest.mock("@/features/entry/AmountEntry", () => ({
	AmountEntry: ({ below }: { below: unknown }) => below,
}));

const envelope = {
	id: FOOD,
	name: "Food",
	assigned: ars(0),
	left: ars(1_000),
	status: "NO_TARGET",
} as unknown as BudgetEnvelope;
const rent = {
	id: RENT,
	name: "Rent",
	assigned: ars(0),
	left: ars(500_000),
} as unknown as BudgetEnvelope;
const data = {
	book: { currency: "ARS", style: "EVERY_DOLLAR" },
	month: { key: 202610, state: "OPEN" },
	toAssign: { poolName: "TO_ASSIGN", amount: ars(85_890_000) },
	groups: [{ id: "g1", name: "Spending", envelopes: [envelope, rent] }],
} as unknown as BudgetMonth;

type Route = "assign" | "move" | "cover";

interface Sheet {
	name: string;
	/** The button that saves. */
	submit: string;
	route: Route;
	preview: "previewAssign" | "previewMove" | "previewCover";
	/** What the device books it as: Food's Left and To assign, before and after. */
	figures: ReturnType<typeof result>;
	/** What the Changes block says of Food once the device's answer is in. */
	shows: RegExp;
	open: () => Promise<Tree>;
	/** Types or picks what makes the body whole and waits for the dry run. */
	fill: (tree: Tree) => Promise<void>;
}

const onClose = jest.fn();
const onDone = jest.fn();
const props = { data, envelope, month: 202610, onClose, onDone };

const typeDigits = (tree: Tree, digits: string) => {
	for (const d of digits) press(tree, d);
};

const SHEETS: Sheet[] = [
	{
		name: "Assign",
		submit: "Assign",
		route: "assign",
		preview: "previewAssign",
		// Add ARS 50,000.00: Food's Left 0.00 to 50,000.00, To assign 858,900.00 to 808,900.00.
		figures: result([0, 5_000_000], [85_890_000, 80_890_000]),
		shows: /Food left ARS 0 to ARS 50,000/,
		open: () => mount(<AssignForm {...props} />),
		fill: async (tree) => {
			typeDigits(tree, "50000");
			await wait(400);
		},
	},
	{
		name: "Move money",
		submit: "Move",
		route: "assign",
		preview: "previewAssign",
		// 25.00 from To assign into Food: Left 10.00 to 35.00.
		figures: result([1_000, 3_500], [85_890_000, 85_887_500]),
		shows: /Food left ARS 10 to ARS 35/,
		open: () => mount(<MoveForm {...props} />),
		fill: async () => {
			act(() => mockFrame.props.keypad.onChange("25"));
			await wait(400);
		},
	},
	{
		name: "Cover",
		submit: "Cover",
		route: "cover",
		preview: "previewCover",
		// The suggested 70,900.00 from To assign: Food's Left -70,900.00 to 0.00.
		figures: result([-7_090_000, 0], [85_890_000, 78_800_000]),
		shows: /Food left -ARS 70,900 to ARS 0/,
		open: () => mount(<CoverForm {...props} />),
		fill: async () => {
			await wait(400);
		},
	},
];

const OVER_CAP = {
	kind: "refused",
	reason: "budget_over_cap",
	code: "OVER_CAP",
	message: "that is more than the envelope holds",
	availableMinor: 2_910_000,
} as MovementAnswer;

const kit = (options?: MovementKitOptions) => movementKit(mockWrites, options);

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	onClose.mockClear();
	onDone.mockClear();
	forgetUndoTokens();
	forgetSent();
});

/** The call's body and idempotency key. */
const sentOf = (call: jest.Mock) => {
	const [body, init] = call.mock.calls[0] as unknown as [
		Record<string, unknown>,
		{ context: { idempotencyKey: string } },
	];
	return { body, key: init.context.idempotencyKey };
};

const opOf = (k: ReturnType<typeof movementKit>): MovementOp =>
	k.writes.bookMovement.mock.calls.at(-1)?.[0] as MovementOp;

describe.each(SHEETS)("$name under the dev flag", (sheet) => {
	const open = async (options?: MovementKitOptions) => {
		const k = kit(options);
		const tree = await sheet.open();
		await wait(50);
		return { k, tree };
	};

	it("both switches on: the dry run is the device's, and Save queues the movement and sends it once under its client id", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, sheet.figures);
		await sheet.fill(tree);
		expect(k.writes.bookMovement).toHaveBeenCalled();
		// Nothing was asked of the server's dry run, and what the sheet shows is the device's answer.
		expect(k.budget[sheet.preview]).not.toHaveBeenCalled();
		expect(words(tree)).toMatch(sheet.shows);
		expect(disabled(tree, sheet.submit)).toBe(false);

		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		const { body, key } = sentOf(k.budget[sheet.route]);
		// The key is the entry's client id: an assign's batch id, a move's or cover's own id.
		const op = opOf(k);
		expect(key).toBe(op.kind === "assign" ? op.body.batchId : op.body.id);
		// The envelope's name and the currency stay on the phone.
		expect(body).not.toHaveProperty("title");
		expect(body).not.toHaveProperty("currency");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onDone).toHaveBeenCalled();
		expect(lastToast().message).toContain("Food");

		// Sent: Undo is the server's, by the movement's or batch's id.
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.budget.undoMovement).toHaveBeenCalledTimes(1);
		expect((k.budget.undoMovement.mock.calls[0] as unknown[])[0]).toMatchObject(
			{
				target: op.kind === "assign" ? { batchId: key } : { movementId: key },
			},
		);
		expect(k.budget.undo).not.toHaveBeenCalled();
	});

	it("offline it waits on the phone and says so; Undo cannot take back what may have reached the server until it can ask", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, sheet.figures);
		k.budget[sheet.route].mockRejectedValue(
			new Error("Network request failed"),
		);
		await sheet.fill(tree);
		await pressAsync(tree, sheet.submit);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toBe(
			"Saved Food on this phone. It syncs when you're online.",
		);
		expect(await k.outbox.all()).toHaveLength(1);
		// A send began, so it may be on the server: offline, Undo changes nothing.
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(lastToast().message).toBe("Couldn't undo. Try again from Activity.");
		expect(await k.outbox.all()).toHaveLength(1);
		expect(k.budget.undoMovement).not.toHaveBeenCalled();
	});

	it("waiting behind a parked write it never leaves the phone, and Undo takes it out of the outbox", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, sheet.figures);
		// A parked expense ahead holds every movement behind it.
		await k.outbox.enqueue({
			clientId: "ahead",
			entity: "expenses",
			kind: "create",
			targetId: "ahead",
			baseVersion: null,
			payload: { id: "ahead" },
		} as never);
		await k.outbox.markConflict("ahead", "refused");
		await sheet.fill(tree);
		await pressAsync(tree, sheet.submit);
		expect(lastToast().message).toBe(
			"Saved Food on this phone. It syncs when you're online.",
		);
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect((await k.outbox.all()).map((e) => e.clientId)).toHaveLength(2);
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.writes.discardMovement).toHaveBeenCalledTimes(1);
		expect((await k.outbox.all()).map((e) => e.clientId)).toEqual(["ahead"]);
		expect(k.budget.undoMovement).not.toHaveBeenCalled();
	});

	it("a write with nothing to write: Save stays off, and one that turns up empty at Save closes with no write and no toast", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => {
			const same = result([0, 0], [85_890_000, 85_890_000]);
			return { ...booked(op, same), kind: "unchanged" } as MovementAnswer;
		};
		await sheet.fill(tree);
		expect(disabled(tree, sheet.submit)).toBe(true);
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();

		// The preview said it moves; by Save another write had made it empty.
		const { k: k2, tree: tree2 } = await open();
		k2.answer.current = (op) => booked(op, sheet.figures);
		await sheet.fill(tree2);
		k2.answer.current = (op) =>
			({
				...booked(op, sheet.figures),
				kind: "unchanged",
			}) as MovementAnswer;
		world.toast.show.mockClear();
		await pressAsync(tree2, sheet.submit);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).not.toHaveBeenCalled();
		expect(k2.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k2.outbox.all()).toEqual([]);
	});

	it("over the cap: the amount says what the envelope holds, Save is off, and nothing is written online", async () => {
		const { k, tree } = await open();
		k.answer.current = () => OVER_CAP;
		await sheet.fill(tree);
		// ARS 29,100.00 is availableMinor 2_910_000, formatted in the book's currency.
		expect(words(tree)).toContain("Only");
		expect(words(tree)).toMatch(/Only .*29,100.* is available\./);
		expect(disabled(tree, sheet.submit)).toBe(true);
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(k.budget[sheet.preview]).not.toHaveBeenCalled();
	});

	it("refused at Save: the sheet stays open with the cap, never writes online and never sends a refused entry", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, sheet.figures);
		await sheet.fill(tree);
		k.answer.current = () => OVER_CAP;
		await pressAsync(tree, sheet.submit);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).toMatch(/Only .*29,100.* is available\./);
		expect(words(tree)).not.toContain("Couldn't save");
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);
		// The draft is kept: the same body can be saved once the device allows it.
		expect(disabled(tree, sheet.submit)).toBe(false);
	});

	it("any other refusal is the generic error, in the sheet", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, sheet.figures);
		await sheet.fill(tree);
		k.answer.current = () =>
			({
				kind: "refused",
				reason: "budget_month_closed",
				code: "MONTH_CLOSED",
				message: "month closed",
			}) as MovementAnswer;
		await pressAsync(tree, sheet.submit);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree)).toContain("Couldn't save. Try again.");
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
	});

	it.each([
		["busy", "Food is still sending. Try again in a moment."],
		["blocked", "Fix Food under Couldn't sync first."],
	] as const)(
		"%s: says so in the sheet, which stays open with the draft, and writes nothing",
		async (kind, line) => {
			const { k, tree } = await open();
			k.answer.current = () => ({ kind }) as MovementAnswer;
			await sheet.fill(tree);
			// Save is on (the server's dry run stands in) and says why it waits when pressed.
			expect(disabled(tree, sheet.submit)).toBe(false);
			await pressAsync(tree, sheet.submit);
			expect(words(tree)).toContain(line);
			expect(onClose).not.toHaveBeenCalled();
			expect(k.budget[sheet.route]).not.toHaveBeenCalled();
			expect(await k.outbox.all()).toEqual([]);
			expect(world.toast.show).not.toHaveBeenCalled();
			expect(disabled(tree, sheet.submit)).toBe(false);
		},
	);

	it("the engine answers online: today's v1 dry run and write, under the same key, with the server's Undo", async () => {
		const { k, tree } = await open();
		k.answer.current = () =>
			({ kind: "online", why: "limits" }) as MovementAnswer;
		await sheet.fill(tree);
		expect(k.budget[sheet.preview]).toHaveBeenCalled();
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		const { body, key } = sentOf(k.budget[sheet.route]);
		expect(k.budget[sheet.preview].mock.calls.at(-1)?.[0]).toEqual(body);
		const wireId =
			"batchId" in body ? (body.batchId as string) : (body.id as string);
		expect(key).toBe(wireId);
		expect(await k.outbox.all()).toEqual([]);
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.budget.undo).toHaveBeenCalledWith(
			{ token: `tok-${sheet.route}` },
			expect.anything(),
		);
	});

	it("the server's switch off: nothing is booked, every call is v1's", async () => {
		const { k, tree } = await open({ server: false });
		k.answer.current = (op) => booked(op, sheet.figures);
		await sheet.fill(tree);
		expect(k.budget[sheet.preview]).toHaveBeenCalled();
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		expect(k.writes.bookMovement).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);
	});

	it("the dev flag off: nothing is booked and the server is not even asked", async () => {
		const { k, tree } = await open({ dev: false });
		await sheet.fill(tree);
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		expect(k.writes.bookMovement).not.toHaveBeenCalled();
		expect(k.platform.serverInfo).not.toHaveBeenCalled();
	});
});

describe("Move money between envelopes", () => {
	it("books a move (not an assign) with the pool out of it, as the device's op", async () => {
		const k = kit();
		const tree = await mount(<MoveForm {...props} />);
		await wait(50);
		k.answer.current = (op) =>
			booked(op, result([1_000, 3_500], [85_890_000, 85_890_000]));
		pressStarting(tree, "Rent,");
		act(() => mockFrame.props.keypad.onChange("25"));
		await wait(400);
		const op = opOf(k);
		expect(op.kind).toBe("move");
		expect(op.body).toMatchObject({
			from: RENT,
			to: FOOD,
			amount: "25.00",
			kind: "MOVE",
		});
		await pressAsync(tree, "Move");
		expect(k.budget.move).toHaveBeenCalledTimes(1);
		expect(k.budget.assign).not.toHaveBeenCalled();
	});
});
