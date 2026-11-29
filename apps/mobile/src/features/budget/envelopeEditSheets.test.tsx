import type { EnvelopeAnswer, EnvelopeOp } from "@retrospend/engine/device";
import { forgetUndoTokens } from "@/features/entry/send";
import { forgetSent } from "@/features/entry/sentRetain";
import {
	ars,
	booked,
	type EnvelopeKitOptions,
	envelopeEditKit,
	FOOD,
	unchanged,
} from "../../../test/envelopeEditKit";
import {
	act,
	disabled,
	lastToast,
	mount,
	press,
	pressAsync,
	type Tree,
	type,
	wait,
	words,
	world,
} from "../../../test/harness";
import { EditForm } from "./EditForm";
import { pick } from "./harness";
import type { BudgetEnvelope, BudgetMonth } from "./source";
import { TargetForm } from "./TargetForm";

// The two envelope sheets that edit (set a target; rename or regroup) with
// real presses, under the two switches (the dev flag and the server's
// envelopeEdits): both on, the dry run is the device's and Save queues the
// edit through the outbox on the envelope's lane; either off, every call is the
// v1 call it always was. What the device refuses or cannot book yet is said in
// the sheet, which stays open with the draft and never writes online. A
// category change is the server's and never goes ahead of an edit still
// waiting on the phone. ARS book; the engine's answers are scripted.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
jest.mock("@/ui/Button", () => require("../../../test/native").buttonMock);
jest.mock("@/ui/Sheet", () => require("../../../test/native").sheetMock);
jest.mock(
	"@/ui/Segmented",
	() => require("../../../test/native").segmentedMock,
);

const food = {
	id: FOOD,
	name: "Food",
	groupId: null,
	assigned: ars(0),
	left: ars(1_000),
	status: "NO_TARGET",
	target: null,
	categoryIds: ["c-food"],
} as unknown as BudgetEnvelope;
const data = {
	book: { currency: "ARS", style: "EVERY_DOLLAR", defaultEnvelopeId: "e-else" },
	month: { key: 202610, state: "OPEN" },
	toAssign: { poolName: "TO_ASSIGN", amount: ars(85_890_000) },
	groups: [{ id: "g1", name: "Spending", envelopes: [food] }],
} as unknown as BudgetMonth;

const onClose = jest.fn();
const onDone = jest.fn();
const props = { data, envelope: food, month: 202610, onClose, onDone };
const LANE = `envelope:${FOOD}`;

type Route = "setTarget" | "updateEnvelope";

interface Sheet {
	name: string;
	submit: string;
	route: Route;
	preview: "previewSetTarget" | "previewUpdateEnvelope";
	entity: string;
	/** The name the toast and the lines say. */
	title: string;
	/** The toast of an edit the server has. */
	saved: string;
	open: () => Promise<Tree>;
	/** Makes the body whole and waits for the dry run. */
	fill: (tree: Tree) => Promise<void>;
}

const SHEETS: Sheet[] = [
	{
		name: "Set a target",
		submit: "Save target",
		route: "setTarget",
		preview: "previewSetTarget",
		entity: "envelopeTarget",
		title: "Food",
		saved: "Target saved for Food",
		open: () => mount(<TargetForm {...props} />),
		fill: async (tree) => {
			press(tree, "Monthly");
			for (const d of "25000") press(tree, d);
			await wait(400);
		},
	},
	{
		name: "Rename or regroup",
		submit: "Save",
		route: "updateEnvelope",
		preview: "previewUpdateEnvelope",
		entity: "envelopeUpdate",
		title: "Eating out",
		saved: "Saved Eating out",
		open: () => mount(<EditForm {...props} />),
		fill: async (tree) => {
			type(tree, "Name", "Eating out");
			await wait(400);
		},
	},
];

const kit = (options?: EnvelopeKitOptions) =>
	envelopeEditKit(mockWrites, options);

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	onClose.mockClear();
	onDone.mockClear();
	forgetUndoTokens();
	forgetSent();
});

const opOf = (k: ReturnType<typeof envelopeEditKit>): EnvelopeOp =>
	k.writes.bookEnvelopeEdit.mock.calls.at(-1)?.[0] as EnvelopeOp;

/** The call's body and idempotency key. */
const sentOf = (call: jest.Mock) => {
	const [body, init] = call.mock.calls[0] as unknown as [
		Record<string, unknown>,
		{ context: { idempotencyKey: string } },
	];
	return { body, key: init.context.idempotencyKey };
};

const REFUSED = {
	kind: "refused",
	reason: "budget_invalid",
	code: "INVALID",
	message: "no",
} as EnvelopeAnswer;
const SYNC_FIRST = {
	kind: "refused",
	reason: "sync_first",
	code: null,
	message: "Sync first",
} as EnvelopeAnswer;

describe.each(SHEETS)("$name under the dev flag", (sheet) => {
	const open = async (options?: EnvelopeKitOptions) => {
		const k = kit(options);
		const tree = await sheet.open();
		await wait(50);
		return { k, tree };
	};
	const queuedLine = `Saved ${sheet.title} on this phone. It syncs when you're online.`;

	it("both switches on: the dry run is the device's, and Save queues the edit on its lane and sends it once under its change id", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op);
		await sheet.fill(tree);
		expect(k.writes.bookEnvelopeEdit).toHaveBeenCalled();
		// Nothing was asked of the server's dry run.
		expect(k.budget[sheet.preview]).not.toHaveBeenCalled();
		expect(disabled(tree, sheet.submit)).toBe(false);

		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		const { body, key } = sentOf(k.budget[sheet.route]);
		const op = opOf(k);
		expect(key).toBe(op.body.id);
		expect(body.id).toBe(op.body.id);
		// The envelope's name for the Sync issues row stays on the phone.
		expect(body).not.toHaveProperty("title");
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onDone).toHaveBeenCalled();
		expect(lastToast().message).toBe(sheet.saved);
		const [entry] = await k.outbox.acked();
		expect(entry).toMatchObject({
			entity: sheet.entity,
			targetId: LANE,
			baseVersion: "4",
		});

		// Sent: Undo is the server's, by the change id and the newest version known (the answer's 5).
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.budget.undoChange).toHaveBeenCalledTimes(1);
		expect(k.budget.undoChange.mock.calls[0]?.[0]).toMatchObject({
			id: op.body.id,
			expectedVersion: 5,
		});
		expect(k.budget.undo).not.toHaveBeenCalled();
		expect(lastToast().message).toBe("Undone");
	});

	it("offline it waits on the phone and says so; Undo cannot take back what may have reached the server until it can ask", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op);
		k.budget[sheet.route].mockRejectedValue(
			new Error("Network request failed"),
		);
		await sheet.fill(tree);
		await pressAsync(tree, sheet.submit);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(lastToast().message).toBe(queuedLine);
		expect(await k.outbox.all()).toHaveLength(1);
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(lastToast().message).toBe("Couldn't undo. Try again from Activity.");
		expect(await k.outbox.all()).toHaveLength(1);
		expect(k.budget.undoChange).not.toHaveBeenCalled();
	});

	it("waiting behind a parked edit of the same envelope it never leaves the phone, and Undo takes it out of the outbox", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op, { after: "ahead" });
		await k.outbox.enqueue({
			clientId: "ahead",
			entity: "envelopeUpdate",
			kind: "update",
			targetId: LANE,
			baseVersion: "4",
			payload: { id: "ahead", envelopeId: FOOD, name: "Earlier" },
		} as never);
		await k.outbox.markConflict("ahead", "refused");
		await sheet.fill(tree);
		await pressAsync(tree, sheet.submit);
		expect(lastToast().message).toBe(queuedLine);
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toHaveLength(2);
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.writes.discardEnvelopeEdit).toHaveBeenCalledTimes(1);
		expect((await k.outbox.all()).map((e) => e.clientId)).toEqual(["ahead"]);
		expect(k.budget.undoChange).not.toHaveBeenCalled();
	});

	it("an edit with nothing to write: closes with no write and no toast, at the dry run or by Save", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => unchanged(op);
		await sheet.fill(tree);
		world.toast.show.mockClear();
		await pressAsync(tree, sheet.submit);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).not.toHaveBeenCalled();
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);

		// The dry run said it changes; by Save another write had made it empty.
		const { k: k2, tree: tree2 } = await open();
		k2.answer.current = (op) => booked(op);
		await sheet.fill(tree2);
		k2.answer.current = (op) => unchanged(op);
		onClose.mockClear();
		world.toast.show.mockClear();
		await pressAsync(tree2, sheet.submit);
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(world.toast.show).not.toHaveBeenCalled();
		expect(k2.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k2.outbox.all()).toEqual([]);
	});

	it("refused by the dry run: its own line, Save off, nothing written online", async () => {
		const { k, tree } = await open();
		k.answer.current = () => REFUSED;
		await sheet.fill(tree);
		expect(words(tree)).toContain("This cannot be done as it is");
		expect(words(tree)).not.toContain("Couldn't save");
		expect(disabled(tree, sheet.submit)).toBe(true);
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(k.budget[sheet.preview]).not.toHaveBeenCalled();
	});

	it("refused at Save: the generic error is the only line, the sheet stays open with the draft, and nothing is written", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op);
		await sheet.fill(tree);
		k.answer.current = () => REFUSED;
		await pressAsync(tree, sheet.submit);
		expect(onClose).not.toHaveBeenCalled();
		expect(words(tree).split("Couldn't save. Try again.")).toHaveLength(2);
		expect(words(tree)).not.toContain("This cannot be done as it is");
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);
		expect(disabled(tree, sheet.submit)).toBe(false);
	});

	it("an envelope with no version yet says Sync first as one line, at the dry run and at Save", async () => {
		const { k, tree } = await open();
		k.answer.current = () => SYNC_FIRST;
		await sheet.fill(tree);
		const line = `Couldn't read ${sheet.title}. Try again in a moment.`;
		expect(words(tree)).toContain(line);
		expect(words(tree)).not.toContain("This cannot be done as it is");
		expect(disabled(tree, sheet.submit)).toBe(true);

		const { k: k2, tree: tree2 } = await open();
		k2.answer.current = (op) => booked(op);
		await sheet.fill(tree2);
		k2.answer.current = () => SYNC_FIRST;
		await pressAsync(tree2, sheet.submit);
		expect(words(tree2)).toContain(line);
		expect(words(tree2)).not.toContain("Couldn't save");
		expect(k2.budget[sheet.route]).not.toHaveBeenCalled();
		expect(onClose).not.toHaveBeenCalled();
	});

	it.each([
		["busy", (t: string) => `${t} is still sending. Try again in a moment.`],
		["blocked", (t: string) => `Fix ${t} under Couldn't sync first.`],
	] as const)(
		"%s: says so in the sheet, which stays open with the draft, and writes nothing",
		async (kind, line) => {
			const { k, tree } = await open();
			k.answer.current = () => ({ kind }) as EnvelopeAnswer;
			await sheet.fill(tree);
			// Save is on (the server's dry run stands in) and says why it waits when pressed.
			expect(disabled(tree, sheet.submit)).toBe(false);
			await pressAsync(tree, sheet.submit);
			expect(words(tree)).toContain(line(sheet.title));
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
			({ kind: "online", why: "limits" }) as EnvelopeAnswer;
		await sheet.fill(tree);
		expect(k.budget[sheet.preview]).toHaveBeenCalled();
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		const { body, key } = sentOf(k.budget[sheet.route]);
		expect(key).toBe(body.id);
		expect(await k.outbox.all()).toEqual([]);
		expect(onClose).toHaveBeenCalledTimes(1);
		await act(async () => {
			await lastToast().undo?.onUndo();
		});
		expect(k.budget.undo).toHaveBeenCalledWith(
			{ token: sheet.route === "setTarget" ? "tok-target" : "tok-update" },
			expect.anything(),
		);
		expect(k.budget.undoChange).not.toHaveBeenCalled();
	});

	it.each([
		["the server's switch off", { server: false }],
		["the dev flag off", { dev: false }],
	] as const)(
		"%s: every call is the v1 call it always was",
		async (_n, options) => {
			const { k, tree } = await open(options);
			k.answer.current = (op) => booked(op);
			await sheet.fill(tree);
			expect(k.writes.bookEnvelopeEdit).not.toHaveBeenCalled();
			expect(k.budget[sheet.preview]).toHaveBeenCalled();
			await pressAsync(tree, sheet.submit);
			expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
			expect(k.writes.bookEnvelopeEdit).not.toHaveBeenCalled();
			expect(await k.outbox.all()).toEqual([]);
			expect(await k.outbox.acked()).toEqual([]);
			expect(onClose).toHaveBeenCalledTimes(1);
		},
	);

	/** The handler Save runs now, kept to press after the sheet has moved on (a press already in flight). */
	const pressedNow = (tree: Tree): (() => void) => {
		const hit = tree.root.findAll(
			(n) =>
				n.props.accessibilityLabel === sheet.submit &&
				typeof n.props.onPress === "function",
		)[0];
		if (!hit) throw new Error(`nothing to press: ${sheet.submit}`);
		return hit.props.onPress as () => void;
	};

	it("the device turns on after the dry run came from the server: the dry run is asked again, and a Save in between writes nothing", async () => {
		const k = kit();
		let release!: () => void;
		k.platform.serverInfo.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () =>
						resolve({ features: { envelopeEdits: true } } as never);
				}),
		);
		k.answer.current = (op) => booked(op);
		const tree = await sheet.open();
		await wait(50);
		await sheet.fill(tree);
		expect(k.budget[sheet.preview]).toHaveBeenCalled();
		expect(k.writes.bookEnvelopeEdit).not.toHaveBeenCalled();
		const stale = pressedNow(tree);
		await act(async () => {
			release();
		});
		await act(async () => {
			stale();
		});
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);
		expect(onClose).not.toHaveBeenCalled();
		await wait(400);
		expect(k.writes.bookEnvelopeEdit).toHaveBeenCalled();
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		expect((await k.outbox.acked()).map((e) => e.entity)).toEqual([
			sheet.entity,
		]);
	});

	it("the device turns off after the dry run was the device's: asked again of the server, and Save writes online", async () => {
		const k = kit({ server: false });
		// The last answer said yes; the server's says no.
		await world.local.cache.write("server.envelopeEdits", 1, true);
		let release!: () => void;
		k.platform.serverInfo.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = () =>
						resolve({ features: { envelopeEdits: false } } as never);
				}),
		);
		k.answer.current = (op) => booked(op);
		const tree = await sheet.open();
		await wait(50);
		await sheet.fill(tree);
		expect(k.writes.bookEnvelopeEdit).toHaveBeenCalled();
		expect(k.budget[sheet.preview]).not.toHaveBeenCalled();
		const stale = pressedNow(tree);
		await act(async () => {
			release();
		});
		await act(async () => {
			stale();
		});
		// A device booking is not saved on the strength of a device dry run the server no longer backs.
		expect(k.budget[sheet.route]).not.toHaveBeenCalled();
		expect(await k.outbox.all()).toEqual([]);
		await wait(400);
		expect(k.budget[sheet.preview]).toHaveBeenCalled();
		const bookings = k.writes.bookEnvelopeEdit.mock.calls.length;
		await pressAsync(tree, sheet.submit);
		expect(k.budget[sheet.route]).toHaveBeenCalledTimes(1);
		expect(k.writes.bookEnvelopeEdit.mock.calls.length).toBe(bookings);
		expect(await k.outbox.acked()).toEqual([]);
	});
});

describe("Rename or regroup: a regroup is booked on the device, a category change stays online", () => {
	const open = async () => {
		const k = kit();
		const tree = await mount(<EditForm {...props} />);
		await wait(50);
		return { k, tree };
	};

	it("a regroup alone is the device's: the op names the group and no name or categories", async () => {
		const { k, tree } = await open();
		k.answer.current = (op) => booked(op);
		pick(tree, "Group", "Spending");
		await wait(400);
		expect(opOf(k)).toMatchObject({
			kind: "updateEnvelope",
			body: { envelopeId: FOOD, groupId: "g1" },
		});
		expect(opOf(k).body).not.toHaveProperty("name");
		expect(opOf(k).body).not.toHaveProperty("categoryIds");
		await pressAsync(tree, "Save");
		expect((await k.outbox.acked()).map((e) => e.entity)).toEqual([
			"envelopeUpdate",
		]);
		expect(sentOf(k.budget.updateEnvelope).body).toMatchObject({
			groupId: "g1",
		});
	});

	it("a category change is the server's write when nothing of this envelope waits: the v1 call with the categories", async () => {
		const { k, tree } = await open();
		// The engine leaves a category change to the server.
		k.answer.current = () =>
			({ kind: "online", why: "categories" }) as EnvelopeAnswer;
		await wait(10);
		pick(tree, "Categories it covers", "Fun");
		await wait(400);
		expect(opOf(k).body).toMatchObject({ categoryIds: ["c-food", "c-fun"] });
		await pressAsync(tree, "Save");
		expect(k.budget.updateEnvelope).toHaveBeenCalledTimes(1);
		expect(sentOf(k.budget.updateEnvelope).body).toMatchObject({
			categoryIds: ["c-food", "c-fun"],
		});
		expect(await k.outbox.all()).toEqual([]);
	});

	/**
	 * What the engine does with a category change (answerEnvelopeEdit): never
	 * ahead of an edit of the envelope that is still on the phone. Read from the
	 * real outbox, so the answer follows what the first Save queued.
	 */
	const engine = (k: ReturnType<typeof envelopeEditKit>) => {
		k.answer.current = (op) => booked(op);
		k.writes.bookEnvelopeEdit.mockImplementation(async (op: EnvelopeOp) => {
			const waiting = (await k.outbox.all()).filter((e) => e.targetId === LANE);
			const categories =
				op.kind === "updateEnvelope" && op.body.categoryIds !== undefined;
			if (!categories) return booked(op);
			if (waiting.some((e) => e.state === "conflict"))
				return { kind: "blocked" } as EnvelopeAnswer;
			if (waiting.length > 0) return { kind: "busy" } as EnvelopeAnswer;
			return { kind: "online", why: "categories" } as EnvelopeAnswer;
		});
	};

	it.each([
		["busy", "an edit of it is queued", false],
		["blocked", "an edit of it is parked", true],
	] as const)(
		"a category change while %s (%s) is held in the sheet, never written online, and the draft stays",
		async (kind, _why, parked) => {
			const { k, tree } = await open();
			engine(k);
			// A rename of this envelope, queued and still on the phone.
			k.budget.updateEnvelope.mockRejectedValue(
				new Error("Network request failed"),
			);
			type(tree, "Name", "Eating out");
			await wait(400);
			await pressAsync(tree, "Save");
			const [waiting] = await k.outbox.all();
			expect(waiting?.targetId).toBe(LANE);
			if (parked && waiting) await k.outbox.markConflict(waiting.clientId, "x");
			k.budget.updateEnvelope.mockClear();
			onClose.mockClear();

			const second = await mount(<EditForm {...props} />);
			await wait(50);
			pick(second, "Categories it covers", "Fun");
			await wait(400);
			// The server's dry run stands in, so Save is on and says why it waits.
			expect(disabled(second, "Save")).toBe(false);
			await pressAsync(second, "Save");
			expect(words(second)).toContain(
				kind === "busy"
					? "Food is still sending. Try again in a moment."
					: "Fix Food under Couldn't sync first.",
			);
			expect(k.budget.updateEnvelope).not.toHaveBeenCalled();
			expect(onClose).not.toHaveBeenCalled();
			expect((await k.outbox.all()).length).toBe(1);
			expect(disabled(second, "Save")).toBe(false);
		},
	);
});
