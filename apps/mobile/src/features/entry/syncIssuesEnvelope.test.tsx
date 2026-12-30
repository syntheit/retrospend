import type { RetrospendClient } from "@retrospend/api-client";
import type { EnvelopeAnswer } from "@retrospend/engine/device";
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
import { flushEntries } from "./queue";
import { SyncIssues } from "./SyncIssues";
import { apiTransport, forgetUndoTokens } from "./send";
import { forgetSent } from "./sentRetain";

// What Couldn't sync shows for a person's queued envelope edits: the real
// sender classifies the server's answer, the real outbox parks it, the real
// list reads it back. An edit that met another device's change reads "Changed
// on another device" and Try again saves it again over the pulled envelope,
// after a dry run, once a pull has shown a newer version; a change id the
// server holds reads "may have been saved" and is Discard only; a refused
// reference is Discard only with the server's plain line.

const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({
	deviceWrites: () => mockWrites(),
	deviceFlagOn: () => mockWrites() !== null,
}));
const mockShowAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...args: unknown[]) => mockShowAlert(...args),
}));

const BOOK = "b0000000-0000-4000-8000-000000000001";
const DINING = "d1000000-0000-4000-8000-000000000001";
const E1 = "a1000000-0000-4000-8000-000000000001";
const LANE = `envelope:${DINING}`;

const dry = {
	changes: [],
	unchanged: [],
	unavailable: [],
	detail: { result: { left: [] } },
};

function kit() {
	const budget = {
		updateEnvelope: jest.fn(async (..._a: unknown[]) => ({
			result: { version: 7 },
			undo: "t-update",
		})),
		setTarget: jest.fn(async (..._a: unknown[]) => ({
			result: { version: 7 },
			undo: "t-target",
		})),
		previewUpdateEnvelope: jest.fn(async (..._a: unknown[]) => dry),
	};
	const platform = {
		serverInfo: jest.fn(async (..._a: unknown[]) => ({
			features: {
				categoryWrites: true,
				wealthWrites: true,
				budgetMoves: true,
				envelopeEdits: true,
			},
		})),
	};
	const writes = {
		storedEnvelope: jest.fn(async () => ({ version: 4 })),
		bookEnvelopeEdit: jest.fn(
			async (..._a: unknown[]): Promise<EnvelopeAnswer> => ({
				kind: "online",
				why: "feature_off",
			}),
		),
		absentSince: jest.fn(async () => false),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
	};
	world.api = { budget, platform } as unknown as RetrospendClient;
	mockWrites.mockReturnValue(writes);
	return { budget, writes };
}

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue(null);
	mockShowAlert.mockReset();
	forgetUndoTokens();
	forgetSent();
});

/** The three edits the sheets queue: the payload each keeps and the route the server takes it on. */
const EDITS = {
	rename: {
		entity: "envelopeUpdate",
		route: "updateEnvelope",
		payload: { name: "Dining out", title: "Dining out" },
	},
	regroup: {
		entity: "envelopeUpdate",
		route: "updateEnvelope",
		payload: { groupId: "g1", title: "Dining" },
	},
	target: {
		entity: "envelopeTarget",
		route: "setTarget",
		payload: {
			kind: "MONTHLY",
			target: { kind: "MONTHLY", amount: "25000.00" },
			title: "Dining",
		},
	},
} as const;

/** Queues an edit of Dining as the phone does and lets the server refuse it with `error`: it parks. */
async function park(
	k: ReturnType<typeof kit>,
	error: Error,
	edit: keyof typeof EDITS = "rename",
) {
	const { entity, route, payload } = EDITS[edit];
	await world.local.outbox.enqueue({
		clientId: E1,
		entity,
		kind: "update",
		targetId: LANE,
		baseVersion: "4",
		payload: { id: E1, envelopeId: DINING, ...payload },
		device: {
			bookedAt: 1,
			changes: [
				{
					table: "envelopes",
					id: DINING,
					before: { id: DINING, bookId: BOOK, version: 4 },
					after: { id: DINING, bookId: BOOK, version: 5 },
				},
			],
			changed: ["name"],
			base: null,
		},
	} as never);
	k.budget[route].mockRejectedValueOnce(error);
	await flushEntries(
		world.local.outbox,
		world.api as never,
		apiTransport(world.api as never),
	);
}

async function render() {
	const tree = await mount(<SyncIssues padded />);
	await wait(50);
	return tree;
}

describe("Couldn't sync rows for envelope edits", () => {
	it("a change id the server holds reads as maybe saved, and is Discard only", async () => {
		const k = kit();
		await park(k, refusal(409, "budget_id_reused"));
		const tree = await render();
		expect(words(tree)).toContain("Dining out");
		expect(words(tree)).toContain("This may have been saved.");
		expect(() => disabled(tree, "Try again, Dining out")).toThrow();
		expect(disabled(tree, "Discard, Dining out")).toBe(false);
	});

	it.each([
		["budget_invalid", 400],
		["budget_not_found", 404],
	] as const)(
		"a refused reference (%s) is Discard only, with the server's plain line",
		async (reason, status) => {
			const k = kit();
			await park(k, refusal(status, reason));
			const tree = await render();
			expect(words(tree)).toContain("The server didn't accept this.");
			expect(() => disabled(tree, "Try again, Dining out")).toThrow();
			expect(disabled(tree, "Discard, Dining out")).toBe(false);
		},
	);

	it.each([
		["a regroup", "regroup"],
		["a target", "target"],
	] as const)(
		"%s names its envelope from the payload, and each refusal reads as the rename's does",
		async (_name, edit) => {
			const k = kit();
			await park(k, refusal(409, "budget_id_reused"), edit);
			const tree = await render();
			expect(words(tree)).toContain("Dining");
			expect(words(tree)).toContain("This may have been saved.");
			expect(() => disabled(tree, "Try again, Dining")).toThrow();
			expect(disabled(tree, "Discard, Dining")).toBe(false);
		},
	);

	it.each([
		["a regroup", "regroup"],
		["a target", "target"],
	] as const)(
		"%s that was refused for what it names is Discard only, with the server's plain line",
		async (_name, edit) => {
			const k = kit();
			await park(k, refusal(404, "budget_not_found"), edit);
			const tree = await render();
			expect(words(tree)).toContain("The server didn't accept this.");
			expect(() => disabled(tree, "Try again, Dining")).toThrow();
			expect(disabled(tree, "Discard, Dining")).toBe(false);
		},
	);

	it("a target that met another device's change reads as changed, and Try again waits for a pull", async () => {
		const k = kit();
		await park(k, refusal(409, "budget_envelope_changed"), "target");
		const tree = await render();
		expect(words(tree)).toContain("Changed on another device");
		expect(disabled(tree, "Try again, Dining")).toBe(false);
		await pressAsync(tree, "Try again, Dining");
		expect(k.budget.setTarget).toHaveBeenCalledTimes(1);
		expect((await world.local.outbox.all()).map((e) => e.state)).toEqual([
			"conflict",
		]);
	});

	it("Discard removes the parked edit and sends nothing", async () => {
		const k = kit();
		await park(k, refusal(409, "budget_id_reused"));
		const tree = await render();
		await pressAsync(tree, "Discard, Dining out");
		expect(await world.local.outbox.all()).toEqual([]);
		expect(k.budget.updateEnvelope).toHaveBeenCalledTimes(1);
	});
});

describe("Try again on an edit that met a newer envelope", () => {
	const changed = () => refusal(409, "budget_envelope_changed");

	it("reads as changed on another device, and sends nothing while no newer version has been pulled", async () => {
		const k = kit();
		await park(k, changed());
		const tree = await render();
		expect(words(tree)).toContain("Changed on another device");
		await pressAsync(tree, "Try again, Dining out");
		// The version it was refused for is the one the store still holds: no dry run, no request.
		expect(k.budget.previewUpdateEnvelope).not.toHaveBeenCalled();
		expect(k.budget.updateEnvelope).toHaveBeenCalledTimes(1);
		expect(mockShowAlert).not.toHaveBeenCalled();
		expect(world.toast.show).toHaveBeenCalledWith({
			message: "Still can't send it. Try again later.",
		});
		expect((await world.local.outbox.all()).map((e) => e.state)).toEqual([
			"conflict",
		]);
	});

	it("after a pull it shows the dry run against the pulled version and, on Save, sends the same edit under a new change id", async () => {
		const k = kit();
		await park(k, changed());
		const tree = await render();
		k.writes.storedEnvelope.mockResolvedValue({ version: 6 });
		k.writes.bookEnvelopeEdit.mockImplementation(
			async (op: unknown): Promise<EnvelopeAnswer> =>
				({
					kind: "booked",
					booked: {
						bookedAt: 1,
						changes: [
							{
								table: "envelopes",
								id: DINING,
								before: { id: DINING, bookId: BOOK, version: 6 },
								after: { id: DINING, bookId: BOOK, version: 7 },
							},
						],
						changed: ["name"],
						base: null,
						envelopeBase: { version: 6 },
					},
					result: { op },
				}) as unknown as EnvelopeAnswer,
		);
		await pressAsync(tree, "Try again, Dining out");
		expect(k.budget.previewUpdateEnvelope.mock.calls[0]?.[0]).toMatchObject({
			envelopeId: DINING,
			name: "Dining out",
			expectedVersion: 6,
		});
		expect(mockShowAlert).toHaveBeenCalledTimes(1);
		expect(mockShowAlert.mock.calls[0]?.[0]).toBe("Save your change again?");
		// Nothing is sent until the person says yes.
		expect(k.budget.updateEnvelope).toHaveBeenCalledTimes(1);
		const buttons = mockShowAlert.mock.calls[0]?.[2] as {
			text: string;
			onPress?: () => Promise<void>;
		}[];
		await act(async () => {
			await buttons.find((b) => b.text === "Save")?.onPress?.();
		});
		expect(k.budget.updateEnvelope).toHaveBeenCalledTimes(2);
		const [sent, init] = k.budget.updateEnvelope.mock.calls[1] as unknown as [
			{ id: string; expectedVersion: number; name: string },
			{ context: { idempotencyKey: string } },
		];
		expect(sent).toMatchObject({ expectedVersion: 6, name: "Dining out" });
		expect(sent.id).not.toBe(E1);
		expect(init.context.idempotencyKey).toBe(sent.id);
		// The parked one is gone; the new one is acked.
		expect(await world.local.outbox.all()).toEqual([]);
		expect((await world.local.outbox.acked()).map((e) => e.clientId)).toEqual([
			sent.id,
		]);
	});
});
