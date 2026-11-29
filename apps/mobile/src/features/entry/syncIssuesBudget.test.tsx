import { budgetClientIdOf } from "@retrospend/api-client/budget-wire";
import type { MovementAnswer, MovementOp } from "@retrospend/engine/device";
import { refusal } from "../../../test/budgetRefusals";
import {
	act,
	disabled,
	mount,
	pressAsync,
	wait,
	words,
	world,
} from "../../../test/harness";
import {
	BOOK,
	booked,
	FOOD,
	movementKit,
	result,
} from "../../../test/movementKit";
import { flushEntries } from "./queue";
import { SyncIssues } from "./SyncIssues";
import { apiTransport, forgetUndoTokens } from "./send";
import { forgetSent } from "./sentRetain";

// What Couldn't sync shows for a person's queued budget movements: the real
// sender classifies the server's answer, the real outbox parks it, the real
// list reads it back. A cap says what the envelope held, a closed month says
// so, and Try again on a closed month books the same movement in the current
// month, shows it, and queues it in place of the parked one only when the
// person says yes. ARS book.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
const mockShowAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...args: unknown[]) => mockShowAlert(...args),
}));

const B1 = "a1000000-0000-4000-8000-000000000001";
const I1 = "a2000000-0000-4000-8000-000000000001";
const M1 = "a3000000-0000-4000-8000-000000000001";
const OLD_MONTH = 202610;
const NEW_MONTH = 202611;

const assign = (amount = "50000.00"): MovementOp => ({
	kind: "assign",
	body: {
		batchId: B1,
		month: OLD_MONTH,
		mode: "add",
		items: [{ id: I1, envelopeId: FOOD, amount }],
	},
});
const move = (): MovementOp => ({
	kind: "move",
	body: {
		id: M1,
		month: OLD_MONTH,
		from: "e-rent",
		to: FOOD,
		amount: "30000.00",
		kind: "MOVE",
	},
});

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	mockShowAlert.mockReset();
	forgetUndoTokens();
	forgetSent();
});

/** Queues `op` as the phone does and lets the server refuse it with `error`: it parks. */
async function park(
	k: ReturnType<typeof movementKit>,
	op: MovementOp,
	error: Error,
	title = "Food",
) {
	const clientId = budgetClientIdOf(op);
	await world.local.outbox.enqueue({
		clientId,
		entity: "budget",
		kind: op.kind,
		targetId: `budget:${BOOK}`,
		baseVersion: null,
		payload: { ...op.body, title, currency: "ARS" },
		device: {
			bookedAt: 1,
			changes: [
				{
					table: "budgetMovements",
					id: clientId,
					before: null,
					after: { id: clientId, bookId: BOOK, month: OLD_MONTH },
				},
			],
			changed: [],
			base: null,
		},
	} as never);
	k.budget[op.kind].mockRejectedValueOnce(error);
	await flushEntries(
		world.local.outbox,
		world.api as never,
		apiTransport(world.api as never),
	);
	return clientId;
}

async function render() {
	const tree = await mount(<SyncIssues />);
	await wait(50);
	return tree;
}

const CAP = refusal(400, "budget_over_cap", { availableMinor: 2_910_000 });
const CLOSED = refusal(400, "budget_month_closed");

describe("Couldn't sync rows for budget movements", () => {
	it("a cap: the envelope's name, the amount, and what the envelope held, formatted in the book's currency", async () => {
		const k = movementKit(mockWrites);
		await park(k, assign(), CAP);
		const tree = await render();
		const said = words(tree);
		expect(said).toContain("Food");
		// An assign names its amount on its one item: ARS 50,000.00.
		expect(said).toMatch(/50,000\.00/);
		// ARS 29,100.00 is availableMinor 2_910_000.
		expect(said).toMatch(/Only .*29,100\.00.* is available\./);
		// The same cap resends as it is: the server decides.
		expect(disabled(tree, "Try again, Food")).toBe(false);
		await pressAsync(tree, "Try again, Food");
		expect(k.budget.assign).toHaveBeenCalledTimes(2);
		expect(mockShowAlert).not.toHaveBeenCalled();
	});

	it("a move reads its amount from the body, and a closed month says so", async () => {
		const k = movementKit(mockWrites);
		await park(k, move(), CLOSED, "Rent");
		const tree = await render();
		expect(words(tree)).toContain("Rent");
		expect(words(tree)).toMatch(/30,000\.00/);
		expect(words(tree)).toContain("That month closed.");
	});

	it("a taken id is Discard only, with the server's plain line", async () => {
		const k = movementKit(mockWrites);
		await park(k, assign(), refusal(409, "budget_id_reused"));
		const tree = await render();
		expect(words(tree)).toContain("The server didn't accept this.");
		expect(() => disabled(tree, "Try again, Food")).toThrow();
		expect(disabled(tree, "Discard, Food")).toBe(false);
	});
});

describe("Try again on a movement whose month closed", () => {
	const current = {
		month: { key: NEW_MONTH, state: "OPEN" },
		groups: [{ id: "g1", envelopes: [{ id: FOOD, name: "Food" }] }],
	};

	async function setup(op: MovementOp = assign()) {
		const k = movementKit(mockWrites);
		k.budget.month.mockResolvedValue(current);
		const old = await park(k, op, CLOSED);
		const tree = await render();
		return { k, tree, old };
	}

	it("never sends it as it was: it books the same movement in the current month and asks first, with the old one still parked", async () => {
		const { k, tree, old } = await setup();
		// Food's Left 0.00 to 50,000.00 in the current month.
		k.answer.current = (op) =>
			booked(op, result([0, 5_000_000], [85_890_000, 80_890_000]));
		await pressAsync(tree, "Try again, Food");
		expect(k.budget.assign).toHaveBeenCalledTimes(1);
		const [, gate] = k.writes.bookMovement.mock.calls[0] as unknown as [
			MovementOp,
			{ replacing: string[] },
		];
		// Booked as if the parked entry were not there (it would answer blocked).
		expect(gate.replacing).toEqual([old]);
		const [op] = k.writes.bookMovement.mock.calls[0] as unknown as [MovementOp];
		expect(op.body.month).toBe(NEW_MONTH);
		expect(budgetClientIdOf(op)).not.toBe(old);
		expect(mockShowAlert).toHaveBeenCalledTimes(1);
		const [title, message] = mockShowAlert.mock.calls[0] as unknown as [
			string,
			string,
			unknown,
		];
		expect(title).toBe("Do this in the current month instead?");
		expect(message).toMatch(/Food left.*50,000/);
		// Nothing is queued or sent until the person says yes.
		const entries = await world.local.outbox.all();
		expect(entries.map((e) => [e.clientId, e.state])).toEqual([
			[old, "conflict"],
		]);
	});

	it("Cancel leaves the parked movement exactly where it was", async () => {
		const { k, tree, old } = await setup();
		k.answer.current = (op) =>
			booked(op, result([0, 5_000_000], [85_890_000, 80_890_000]));
		await pressAsync(tree, "Try again, Food");
		expect(mockShowAlert).toHaveBeenCalledTimes(1);
		expect((await world.local.outbox.all()).map((e) => e.clientId)).toEqual([
			old,
		]);
		expect(k.budget.assign).toHaveBeenCalledTimes(1);
	});

	it("yes: the new movement is queued under new ids in the current month and sent, and the old one is gone", async () => {
		const { k, tree, old } = await setup();
		k.answer.current = (op) =>
			booked(op, result([0, 5_000_000], [85_890_000, 80_890_000]));
		await pressAsync(tree, "Try again, Food");
		const buttons = mockShowAlert.mock.calls[0]?.[2] as {
			text: string;
			onPress?: () => Promise<void>;
		}[];
		const yes = buttons.find((b) => b.text === "Save");
		await act(async () => {
			await yes?.onPress?.();
		});
		expect(k.budget.assign).toHaveBeenCalledTimes(2);
		const [sent, init] = k.budget.assign.mock.calls[1] as unknown as [
			{ batchId: string; month: number; items: { id: string }[] },
			{ context: { idempotencyKey: string } },
		];
		expect(sent.month).toBe(NEW_MONTH);
		expect(sent.batchId).not.toBe(old);
		expect(sent.items[0]?.id).not.toBe(I1);
		expect(init.context.idempotencyKey).toBe(sent.batchId);
		// The parked one is gone; the new one is acked.
		expect(await world.local.outbox.all()).toEqual([]);
		expect((await world.local.outbox.acked()).map((e) => e.clientId)).toEqual([
			sent.batchId,
		]);
	});

	it("a movement the device cannot book in the current month leaves it parked with the generic line", async () => {
		const { k, tree, old } = await setup();
		for (const answer of [
			{ kind: "busy" },
			{ kind: "blocked" },
			{ kind: "online", why: "limits" },
			{
				kind: "refused",
				reason: "budget_over_cap",
				code: "OVER_CAP",
				message: "x",
				availableMinor: 1,
			},
		] as MovementAnswer[]) {
			k.answer.current = () => answer;
			world.toast.show.mockClear();
			mockShowAlert.mockClear();
			await pressAsync(tree, "Try again, Food");
			expect(mockShowAlert).not.toHaveBeenCalled();
			expect(world.toast.show).toHaveBeenCalledWith({
				message: "Still can't send it. Try again later.",
			});
		}
		expect((await world.local.outbox.all()).map((e) => e.clientId)).toEqual([
			old,
		]);
		expect(k.budget.assign).toHaveBeenCalledTimes(1);
	});

	/** A second entry parked for `reason`, as a retry or a restart can leave it. */
	async function parkAlso(op: MovementOp, reason = "budget_month_closed") {
		const clientId = budgetClientIdOf(op);
		await world.local.outbox.enqueue({
			clientId,
			entity: "budget",
			kind: op.kind,
			targetId: `budget:${BOOK}`,
			baseVersion: null,
			payload: { ...op.body, title: "Rent", currency: "ARS" },
			device: { bookedAt: 1, changes: [], changed: [], base: null },
		} as never);
		await world.local.outbox.markConflict(clientId, reason);
		return clientId;
	}

	it("two November movements parked for their month: one Try again asks once and books both in December, in order, and sends them", async () => {
		const { k, tree, old } = await setup();
		const second = await parkAlso(move());
		const answers: MovementAnswer[] = [];
		k.answer.current = (op) => {
			const a = booked(op, result([0, 5_000_000], [85_890_000, 80_890_000]));
			answers.push(a);
			return a;
		};
		await pressAsync(tree, "Try again, Food");
		expect(mockShowAlert).toHaveBeenCalledTimes(1);
		const [title, message] = mockShowAlert.mock.calls[0] as unknown as [
			string,
			string,
		];
		expect(title).toBe("Do this in the current month instead?");
		// The first movement's figure and the one more behind it.
		expect(message).toMatch(/Food left.*50,000.* and 1 more/);
		const gate = (k.writes.bookMovement.mock.calls[0] as unknown[])[1];
		expect(gate).toMatchObject({ replacing: [old, second] });
		// Asked once, nothing changed yet.
		expect((await world.local.outbox.all()).map((e) => e.clientId)).toEqual([
			old,
			second,
		]);
		const buttons = mockShowAlert.mock.calls[0]?.[2] as {
			text: string;
			onPress?: () => Promise<void>;
		}[];
		await act(async () => {
			await buttons.find((b) => b.text === "Save")?.onPress?.();
		});
		expect(await world.local.outbox.all()).toEqual([]);
		// Both sent in December, the assign first, as they were queued.
		expect(k.budget.assign).toHaveBeenCalledTimes(2);
		expect(k.budget.move).toHaveBeenCalledTimes(1);
		expect((k.budget.assign.mock.calls[1] as unknown[])[0]).toMatchObject({
			month: NEW_MONTH,
		});
		expect((k.budget.move.mock.calls[0] as unknown[])[0]).toMatchObject({
			month: NEW_MONTH,
			from: "e-rent",
		});
		const acked = await world.local.outbox.acked();
		expect(
			acked
				.map((e) => e.payload)
				.map((p) => (p as { replaces: string }).replaces),
		).toEqual([old, second]);
	});

	it("a movement parked for a cap still blocks: the ask is not offered and nothing is replaced", async () => {
		const { k, tree, old } = await setup();
		const capped = await parkAlso(move(), "budget_over_cap");
		// The engine answers blocked while a parked write that is not being replaced is ahead.
		k.answer.current = () => ({ kind: "blocked" }) as MovementAnswer;
		await pressAsync(tree, "Try again, Food");
		expect(mockShowAlert).not.toHaveBeenCalled();
		const gate = (k.writes.bookMovement.mock.calls[0] as unknown[])[1];
		// Only the month-closed entry is named; the cap-parked one is not.
		expect(gate).toMatchObject({ replacing: [old] });
		expect(gate).not.toMatchObject({ replacing: [old, capped] });
		expect((await world.local.outbox.all()).map((e) => e.clientId)).toEqual([
			old,
			capped,
		]);
	});

	it("a stop after the replacement was queued: Try again discards the old entry and asks nothing", async () => {
		const { k, tree, old } = await setup();
		// The new entry made it into the outbox; the old one's discard did not.
		await world.local.outbox.enqueue({
			clientId: "a1000000-0000-4000-8000-0000000000ff",
			entity: "budget",
			kind: "assign",
			targetId: `budget:${BOOK}`,
			baseVersion: null,
			payload: { ...assign().body, batchId: "x", replaces: old },
			device: { bookedAt: 1, changes: [], changed: [], base: null },
		} as never);
		await pressAsync(tree, "Try again, Food");
		expect(mockShowAlert).not.toHaveBeenCalled();
		expect(k.writes.bookMovement).not.toHaveBeenCalled();
		expect((await world.local.outbox.all()).map((e) => e.clientId)).toEqual([
			"a1000000-0000-4000-8000-0000000000ff",
		]);
	});

	it("an ARS move: the same ask, in the current month, with the move's own ids", async () => {
		const { k, tree, old } = await setup(move());
		k.answer.current = (op) =>
			booked(op, result([1_000, 3_001_000], [85_890_000, 85_890_000]));
		await pressAsync(tree, "Try again, Food");
		const [op] = k.writes.bookMovement.mock.calls[0] as unknown as [MovementOp];
		expect(op).toMatchObject({
			kind: "move",
			body: { month: NEW_MONTH, from: "e-rent", to: FOOD, amount: "30000.00" },
		});
		expect(budgetClientIdOf(op)).not.toBe(old);
		expect(budgetClientIdOf(op)).not.toBe(M1);
		expect(mockShowAlert).toHaveBeenCalledTimes(1);
	});
});
