import {
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
} from "@retrospend/api-client/envelope-wire";
import {
	ENVELOPE_TARGET_ENTITY as ENGINE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY as ENGINE_UPDATE_ENTITY,
} from "@retrospend/engine";
import {
	LEAVES_BUDGET_ALONE as ENGINE_LEAVES_BUDGET_ALONE,
	type EnvelopeAnswer,
	type EnvelopeOp,
	envelopeEntityOf as engineEntityOf,
	envelopeClientIdOf,
} from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { createOutbox } from "@/data/outbox";
import { LEAVES_BUDGET_ALONE, waitsForBudgetWrites } from "@/data/outbox-chain";
import { createMemoryStore } from "@/data/store";
import { parkedFrom, rebases } from "@/features/entry/parked-entry";
import { flushEntries, requeueEntry } from "@/features/entry/queue";
import {
	apiTransport,
	forgetUndoTokens,
	isEntryEntity,
	PARKED_SERVER_OFF,
	undoFor,
} from "@/features/entry/send";
import { refusal } from "../../../test/budgetRefusals";
import { takesWrites } from "../../../test/serverFlags";
import {
	type EnvelopeEditDevice,
	envelopeEditsAhead,
	envelopeEntityOf,
	queueEnvelopeEditOnDevice,
	undoEnvelopeEditOnDevice,
} from "./deviceEnvelopeEdits";
import {
	commitEnvelopeRebase,
	envelopeOffer,
	planEnvelopeRebase,
} from "./rebaseEnvelope";

// A person's set-target, rename or regroup under the dev flag, through the real
// outbox and the real sender, with the engine's answers scripted: what is
// queued under which ids and lane, what is sent and how, what parks it and how,
// Try again over the pulled envelope, the order against movements, and Undo.
// Versions are the envelope's own count: the answers say 5, 6 and so on.

const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));
let mockNextId = 0;
jest.mock("@/data/ids", () => ({
	newClientId: () =>
		`00000000-0000-4000-8000-${String(++mockNextId).padStart(12, "0")}`,
}));

const BOOK = "b0000000-0000-4000-8000-000000000001";
const DINING = "d1000000-0000-4000-8000-000000000001";
const RENT = "d1000000-0000-4000-8000-000000000002";
const GROUP = "c1000000-0000-4000-8000-000000000001";
const E1 = "a1000000-0000-4000-8000-000000000001";
const E2 = "a1000000-0000-4000-8000-000000000002";
const E3 = "a1000000-0000-4000-8000-000000000003";
const M1 = "a3000000-0000-4000-8000-000000000001";
const EXPENSE = "e7000000-0000-4000-8000-000000000001";
const LANE = `envelope:${DINING}`;
const RESULT = { marker: "edit" } as never;

const TARGET_BODY = {
	kind: "MONTHLY",
	amount: "200000.00",
	mode: "REFILL",
	cadence: "MONTH",
} as const;
const target = (id = E1, expectedVersion?: number): EnvelopeOp => ({
	kind: "setTarget",
	body: {
		id,
		envelopeId: DINING,
		kind: "MONTHLY",
		target: {
			kind: "MONTHLY",
			amount: "200000.00",
			mode: "REFILL",
			cadence: "MONTH",
		},
		...(expectedVersion !== undefined ? { expectedVersion } : {}),
	},
});
const rename = (id = E1, name = "Dining out"): EnvelopeOp => ({
	kind: "updateEnvelope",
	body: { id, envelopeId: DINING, name },
});
const regroup = (id = E1, groupId: string | null = GROUP): EnvelopeOp => ({
	kind: "updateEnvelope",
	body: { id, envelopeId: DINING, groupId },
});

/** The engine's `booked` answer: the envelope row before and after (no name), based on `base`. */
const booked = (
	_id: string,
	base: { version: number } | { after: string },
	version = 4,
	extra: Record<string, unknown> = {},
): EnvelopeAnswer =>
	({
		kind: "booked",
		booked: {
			bookedAt: 1,
			changes: [
				{
					table: "envelopes",
					id: DINING,
					before: { id: DINING, bookId: BOOK, version },
					after: { id: DINING, bookId: BOOK, version: version + 1 },
				},
			],
			changed: [],
			base: null,
			envelopeBase: base,
			...extra,
		},
		result: RESULT,
	}) as unknown as EnvelopeAnswer;

/** A server whose envelope routes answer the next version of `versions`, and record each call. */
function server(versions: number[] = [5, 6, 7, 8]) {
	const calls: string[] = [];
	let next = 0;
	const write = (name: string) =>
		jest.fn(async (..._args: unknown[]) => {
			calls.push(name);
			return {
				result: { version: versions[next++] ?? 99 },
				undo: `t-${name}`,
			};
		});
	const budget = {
		setTarget: write("setTarget"),
		updateEnvelope: write("updateEnvelope"),
		undoChange: jest.fn(async (..._args: unknown[]) => {
			calls.push("undo");
			return { result: { version: versions[next++] ?? 99 }, undo: null };
		}),
		previewSetTarget: jest.fn(async (..._args: unknown[]) => ({
			preview: "target",
		})),
		previewUpdateEnvelope: jest.fn(async (..._args: unknown[]) => ({
			preview: "update",
		})),
		move: jest.fn(async () => {
			calls.push("move");
			return { result: {}, undo: "t-move" };
		}),
	};
	const expenses = {
		create: jest.fn(async () => {
			calls.push("expense");
			return { undo: "t-exp", expense: { updatedAt: "v1" } };
		}),
	};
	return { calls, budget, api: { budget, expenses } };
}

function deviceWith(
	api: Record<string, unknown>,
	features?: Record<string, boolean>,
) {
	const outbox = createOutbox(createMemoryStore(), "scope");
	const writes = {
		bookEnvelopeEdit: jest.fn(),
		discardEnvelopeEdit: jest.fn(async () => ({ kind: "ok" })),
		overlayEnvelope: jest.fn(
			async () => ({ version: 4 }) as { version: number } | null,
		),
		storedEnvelope: jest.fn(
			async () => ({ version: 4 }) as { version: number } | null,
		),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
	};
	mockWrites.mockReturnValue(writes);
	const client = takesWrites(api, {
		categoryWrites: true,
		wealthWrites: true,
		budgetMoves: true,
		envelopeEdits: true,
		...features,
	});
	const device: EnvelopeEditDevice = {
		api: client,
		outbox,
		writes: writes as unknown as DeviceWrites,
		envelopeEdits: true,
	};
	return { device, outbox, writes, client };
}

const flush = (d: ReturnType<typeof deviceWith>) =>
	flushEntries(d.outbox, d.client, apiTransport(d.client));

/** An expense parked ahead of an edit that waits for it (`chainOn`), so the edit never begins a send. */
async function parkedExpense(outbox: ReturnType<typeof deviceWith>["outbox"]) {
	await outbox.enqueue({
		clientId: EXPENSE,
		entity: "expenses",
		kind: "create",
		targetId: EXPENSE,
		baseVersion: null,
		payload: { id: EXPENSE, title: "Book" },
	});
	await outbox.markConflict(EXPENSE, "bad_request");
}
const heldBehindExpense = { chainOn: [EXPENSE] };

const options = (key: string) =>
	expect.objectContaining({ context: { idempotencyKey: key } });

beforeEach(() => {
	forgetUndoTokens();
	mockWrites.mockReset();
	mockNextId = 0;
});

describe("queueing and sending an envelope edit", () => {
	it("a set-target goes out under its change id with the version it read, and the ack adopts the answered version", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		const out = await queueEnvelopeEditOnDevice(
			d.device,
			target(E1, 4),
			"Dining",
		);
		expect(out).toMatchObject({
			settled: "synced",
			clientId: E1,
			result: RESULT,
		});
		expect(s.budget.setTarget).toHaveBeenCalledWith(
			{
				id: E1,
				envelopeId: DINING,
				kind: "MONTHLY",
				target: TARGET_BODY,
				expectedVersion: 4,
			},
			options(E1),
		);
		const [acked] = await d.outbox.acked();
		expect(acked).toMatchObject({
			entity: ENVELOPE_TARGET_ENTITY,
			kind: "update",
			clientId: E1,
			targetId: LANE,
			ack: { version: "5" },
		});
		// The name rides in the entry for Sync issues and is never sent.
		expect(acked?.payload).toMatchObject({ title: "Dining" });
		expect(undoFor(E1)).toMatchObject({
			target: LANE,
			envelope: { envelopeId: DINING, changeId: E1 },
		});
	});

	it("a rename goes out with its name, and a regroup without one: a name is sent only when it changed", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookEnvelopeEdit
			.mockResolvedValueOnce(booked(E1, { version: 4 }))
			.mockResolvedValueOnce(booked(E2, { version: 5 }, 5));
		await queueEnvelopeEditOnDevice(d.device, rename(E1));
		await queueEnvelopeEditOnDevice(d.device, regroup(E2));
		expect(s.budget.updateEnvelope.mock.calls[0]?.[0]).toEqual({
			id: E1,
			envelopeId: DINING,
			name: "Dining out",
			expectedVersion: 4,
		});
		const second = s.budget.updateEnvelope.mock.calls[1]?.[0] as Record<
			string,
			unknown
		>;
		expect(second).toEqual({
			id: E2,
			envelopeId: DINING,
			groupId: GROUP,
			expectedVersion: 5,
		});
		expect(second).not.toHaveProperty("name");
	});

	it("never sends an icon, a color, categories or a title, whatever the payload holds", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await d.outbox.enqueue({
			clientId: E1,
			entity: ENVELOPE_UPDATE_ENTITY,
			kind: "update",
			targetId: LANE,
			baseVersion: "4",
			payload: {
				id: "ignored",
				envelopeId: DINING,
				name: "Dining out",
				icon: "x",
				color: "red",
				categoryIds: ["c"],
				title: "label",
			},
		});
		await flush(d);
		expect(s.budget.updateEnvelope.mock.calls[0]?.[0]).toEqual({
			id: E1,
			envelopeId: DINING,
			name: "Dining out",
			expectedVersion: 4,
		});
	});

	it("a second edit of the same envelope waits on its lane and goes out with the version the first answered", async () => {
		const s = server();
		const d = deviceWith(s.api);
		// Offline for the two flushes the queueing makes, then back.
		s.budget.setTarget
			.mockRejectedValueOnce(new Error("Network request failed"))
			.mockRejectedValueOnce(new Error("Network request failed"));
		d.writes.bookEnvelopeEdit
			.mockResolvedValueOnce(booked(E1, { version: 4 }))
			.mockResolvedValueOnce(booked(E2, { after: E1 }, 5));
		expect(await queueEnvelopeEditOnDevice(d.device, target(E1))).toMatchObject(
			{
				settled: "queued",
			},
		);
		expect(await queueEnvelopeEditOnDevice(d.device, rename(E2))).toMatchObject(
			{
				settled: "queued",
			},
		);
		const [first, second] = await d.outbox.all();
		expect(first).toMatchObject({
			clientId: E1,
			baseVersion: "4",
			targetId: LANE,
		});
		expect(second).toMatchObject({
			clientId: E2,
			baseVersion: { after: E1 },
			targetId: LANE,
			entity: ENVELOPE_UPDATE_ENTITY,
		});
		expect(await flush(d)).toMatchObject({ sent: 2 });
		expect(s.calls).toEqual(["setTarget", "updateEnvelope"]);
		// The ack of the first (5) is the second's version: on the wire and on its booked row.
		expect(s.budget.updateEnvelope.mock.calls[0]?.[0]).toMatchObject({
			expectedVersion: 5,
		});
		const acked = await d.outbox.acked();
		expect(acked.map((e) => [e.clientId, e.ack.version])).toEqual([
			[E1, "5"],
			[E2, "6"],
		]);
		const row = acked[1]?.device?.changes[0] as unknown as
			| { before: { version: number } }
			| undefined;
		expect(row?.before.version).toBe(5);
	});

	it("queues nothing for an answer that is not booked, and sends nothing", async () => {
		const s = server();
		const d = deviceWith(s.api);
		const refused = {
			kind: "refused",
			reason: "budget_invalid",
			code: "INVALID",
			message: "an envelope that is not there",
		} as const;
		const answers: [EnvelopeAnswer, unknown][] = [
			[{ kind: "online", why: "limits" }, { settled: "online" }],
			[{ kind: "busy" }, { settled: "busy" }],
			[{ kind: "blocked" }, { settled: "blocked" }],
			[refused, { settled: "refused", ...refused, kind: undefined }],
			[
				{ kind: "unchanged", result: RESULT },
				{ settled: "unchanged", result: RESULT },
			],
		];
		for (const [answer, expected] of answers) {
			d.writes.bookEnvelopeEdit.mockResolvedValueOnce(answer);
			const got = await queueEnvelopeEditOnDevice(d.device, regroup());
			expect(got).toMatchObject(
				JSON.parse(JSON.stringify(expected)) as Record<string, unknown>,
			);
		}
		expect(await d.outbox.all()).toEqual([]);
		expect(await d.outbox.acked()).toEqual([]);
		expect(s.calls).toEqual([]);
	});

	it("never queues an edit the booking names no version for", async () => {
		const s = server();
		const d = deviceWith(s.api);
		const answer = booked(E1, { version: 4 }) as Extract<
			EnvelopeAnswer,
			{ kind: "booked" }
		>;
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce({
			...answer,
			booked: { ...answer.booked, envelopeBase: undefined },
		});
		expect(await queueEnvelopeEditOnDevice(d.device, rename())).toEqual({
			settled: "online",
		});
		expect(await d.outbox.all()).toEqual([]);
	});

	it("with the server's flag off the engine is still asked, and an online answer writes nothing on the phone", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce({
			kind: "online",
			why: "feature_off",
		});
		expect(
			await queueEnvelopeEditOnDevice(
				{ ...d.device, envelopeEdits: false },
				rename(),
			),
		).toEqual({ settled: "online" });
		expect(d.writes.bookEnvelopeEdit).toHaveBeenCalledWith(expect.anything(), {
			envelopeEdits: false,
		});
		expect(await d.outbox.all()).toEqual([]);
	});

	it("with the flag off a write the engine would hold stays held, and a booking is never queued on the engine's word", async () => {
		const s = server();
		const d = deviceWith(s.api);
		const off = { ...d.device, envelopeEdits: false };
		for (const kind of ["busy", "blocked"] as const) {
			d.writes.bookEnvelopeEdit.mockResolvedValueOnce({ kind });
			expect(await queueEnvelopeEditOnDevice(off, rename())).toEqual({
				settled: kind,
			});
		}
		// Not an answer the engine gives with the switch off; fail closed all the same.
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		expect(await queueEnvelopeEditOnDevice(off, rename())).toEqual({
			settled: "online",
		});
		expect(await d.outbox.all()).toEqual([]);
		expect(s.budget.updateEnvelope).not.toHaveBeenCalled();
	});

	it("an entry whose lane and body name different envelopes is parked and never sent", async () => {
		const s = server();
		const d = deviceWrites_entry(s);
		await d.outbox.enqueue({
			clientId: E1,
			entity: ENVELOPE_UPDATE_ENTITY,
			kind: "update",
			targetId: `envelope:${RENT}`,
			baseVersion: "4",
			payload: { envelopeId: DINING, name: "x" },
		});
		await flush(d);
		expect((await d.outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: "no_body",
		});
		expect(s.budget.updateEnvelope).not.toHaveBeenCalled();
	});

	it("an edit with no version to check is parked and never sent", async () => {
		const s = server();
		const d = deviceWrites_entry(s);
		await d.outbox.enqueue({
			clientId: E1,
			entity: ENVELOPE_TARGET_ENTITY,
			kind: "update",
			targetId: LANE,
			baseVersion: null,
			payload: target().body,
		});
		await flush(d);
		expect((await d.outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: "no_stamp",
		});
		expect(s.budget.setTarget).not.toHaveBeenCalled();
	});

	it("an envelope edit is one the sender knows, and it has no create", async () => {
		expect(isEntryEntity(ENVELOPE_TARGET_ENTITY)).toBe(true);
		expect(isEntryEntity(ENVELOPE_UPDATE_ENTITY)).toBe(true);
		const s = server();
		const d = deviceWrites_entry(s);
		await d.outbox.enqueue({
			clientId: E1,
			entity: ENVELOPE_UPDATE_ENTITY,
			kind: "create",
			targetId: LANE,
			baseVersion: null,
			payload: { envelopeId: DINING, name: "x" },
		});
		expect(await flush(d)).toMatchObject({ sent: 0 });
		expect(s.calls).toEqual([]);
	});
});

/** A device over a scripted server, for tests that put entries in the outbox by hand. */
function deviceWrites_entry(s: ReturnType<typeof server>) {
	return deviceWith(s.api);
}

describe("an envelope edit the server refuses is parked on its reason", () => {
	it("a stale version: parked as budget_envelope_changed, Try again re-bases and the first resend never repeats the stale version", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.updateEnvelope.mockRejectedValueOnce(
			refusal(409, "budget_envelope_changed"),
		);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		expect(
			await queueEnvelopeEditOnDevice(d.device, rename(E1), "Dining"),
		).toMatchObject({ settled: "parked", reason: "budget_envelope_changed" });
		const [entry] = await d.outbox.all();
		const parked = parkedFrom(entry as never);
		expect(parked).toMatchObject({ retryable: true, title: "Dining" });
		expect(rebases(parked)).toBe(true);
		// No newer version has been pulled: the same refusal would come back.
		d.writes.storedEnvelope.mockResolvedValue({ version: 4 });
		expect(
			await planEnvelopeRebase({
				outbox: d.outbox,
				writes: d.device.writes,
				clientId: E1,
			}),
		).toBeNull();
		// A pull brought version 6: the edit is saved again over it, under a new change id.
		d.writes.storedEnvelope.mockResolvedValue({ version: 6 });
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
			booked("00000000-0000-4000-8000-000000000001", { version: 6 }, 6),
		);
		const done = jest.fn(async (_next: string) => true);
		const offer = await envelopeOffer({
			outbox: d.outbox,
			api: d.client,
			writes: d.device.writes,
			clientId: E1,
			options: { signal: new AbortController().signal },
			done,
		});
		expect(offer).toMatchObject({
			kind: "update",
			diff: { preview: "update" },
		});
		// The dry run names the pulled version, the same fields, and no stale one.
		expect(s.budget.previewUpdateEnvelope.mock.calls[0]?.[0]).toMatchObject({
			envelopeId: DINING,
			name: "Dining out",
			expectedVersion: 6,
		});
		expect(await offer?.save()).toBe(true);
		// Booked as if the parked entry were not there.
		expect(d.writes.bookEnvelopeEdit).toHaveBeenLastCalledWith(
			expect.objectContaining({ kind: "updateEnvelope" }),
			{ envelopeEdits: true, replacing: [E1] },
		);
		const [next] = await d.outbox.all();
		expect(next).toMatchObject({
			clientId: expect.not.stringMatching(E1),
			entity: ENVELOPE_UPDATE_ENTITY,
			targetId: LANE,
			baseVersion: "6",
			state: "pending",
			payload: { envelopeId: DINING, name: "Dining out", title: "Dining" },
		});
		expect((await d.outbox.all()).some((e) => e.clientId === E1)).toBe(false);
		await flush(d);
		expect(s.budget.updateEnvelope.mock.calls[1]?.[0]).toMatchObject({
			expectedVersion: 6,
			name: "Dining out",
		});
		expect(done).toHaveBeenCalledWith(next?.clientId);
	});

	it("a re-base parks the later edits of the lane, which are re-based on their own", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.setTarget.mockRejectedValueOnce(
			refusal(409, "budget_envelope_changed"),
		);
		d.writes.bookEnvelopeEdit
			.mockResolvedValueOnce(booked(E1, { version: 4 }))
			.mockResolvedValueOnce(booked(E2, { after: E1 }, 5));
		await queueEnvelopeEditOnDevice(d.device, target(E1));
		await queueEnvelopeEditOnDevice(d.device, rename(E2));
		d.writes.storedEnvelope.mockResolvedValue({ version: 6 });
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
			booked("00000000-0000-4000-8000-000000000001", { version: 6 }, 6),
		);
		const next = await commitEnvelopeRebase({
			outbox: d.outbox,
			writes: d.device.writes,
			clientId: E1,
			plan: {
				entity: ENVELOPE_TARGET_ENTITY,
				envelopeId: DINING,
				fields: { kind: "MONTHLY", target: TARGET_BODY },
				version: 6,
			},
		});
		expect(next).not.toBeNull();
		// Booked without the entry it replaces and without the edit chained after it.
		expect(d.writes.bookEnvelopeEdit).toHaveBeenLastCalledWith(
			expect.objectContaining({ kind: "setTarget" }),
			{ envelopeEdits: true, replacing: [E1, E2] },
		);
		const all = await d.outbox.all();
		expect(all.map((e) => [e.clientId === E2 ? "E2" : "new", e.state])).toEqual(
			[
				["new", "pending"],
				["E2", "conflict"],
			],
		);
		expect(all[1]?.lastError).toBe("expense_changed");
	});

	it("a rebase that is not parked any more, or that the device refuses, swaps nothing", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		s.budget.updateEnvelope.mockRejectedValueOnce(
			refusal(409, "budget_envelope_changed"),
		);
		await queueEnvelopeEditOnDevice(d.device, rename(E1));
		d.writes.storedEnvelope.mockResolvedValue({ version: 6 });
		const plan = await planEnvelopeRebase({
			outbox: d.outbox,
			writes: d.device.writes,
			clientId: E1,
		});
		expect(plan).not.toBeNull();
		// The envelope is archived now: the device refuses, and the parked entry stays.
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce({
			kind: "refused",
			reason: "budget_invalid",
			code: "INVALID",
			message: "archived",
		});
		expect(
			await commitEnvelopeRebase({
				outbox: d.outbox,
				writes: d.device.writes,
				clientId: E1,
				plan: plan as never,
			}),
		).toBeNull();
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([E1]);
		// An entry that is not parked is never swapped.
		await requeueEntry(d.outbox, E1);
		expect(
			await commitEnvelopeRebase({
				outbox: d.outbox,
				writes: d.device.writes,
				clientId: E1,
				plan: plan as never,
			}),
		).toBeNull();
	});

	it("a change id the server holds (a retry after its answer window): parked as maybe saved, never acked, Discard only", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.setTarget.mockRejectedValueOnce(refusal(409, "budget_id_reused"));
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		expect(await queueEnvelopeEditOnDevice(d.device, target(E1))).toMatchObject(
			{
				settled: "parked",
				reason: "budget_id_reused",
			},
		);
		expect(await d.outbox.acked()).toEqual([]);
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({
			state: "conflict",
			lastError: "budget_id_reused",
		});
		const parked = parkedFrom(entry as never);
		expect(parked.retryable).toBe(false);
		expect(rebases(parked)).toBe(false);
		expect(
			await planEnvelopeRebase({
				outbox: d.outbox,
				writes: d.device.writes,
				clientId: E1,
			}),
		).not.toBeNull();
	});

	it.each([
		["budget_invalid", 400],
		["budget_not_found", 404],
	] as const)(
		"a refused reference (%s): parked, Discard only, never retried",
		async (reason, status) => {
			const s = server();
			const d = deviceWith(s.api);
			s.budget.setTarget.mockRejectedValueOnce(refusal(status, reason));
			d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
				booked(E1, { version: 4 }),
			);
			expect(
				await queueEnvelopeEditOnDevice(d.device, target(E1)),
			).toMatchObject({
				settled: "parked",
				reason,
			});
			const [entry] = await d.outbox.all();
			const parked = parkedFrom(entry as never);
			expect(parked.retryable).toBe(false);
			expect(rebases(parked)).toBe(false);
			// Sent again it is parked again, so it is never put back in line by a flush.
			expect(await flush(d)).toMatchObject({ sent: 0 });
			expect(s.budget.setTarget).toHaveBeenCalledTimes(1);
		},
	);

	it("a refusal with no reason (a server before 1.19.0) is parked on its code, Discard only", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.updateEnvelope.mockRejectedValueOnce(
			Object.assign(new Error("bad_request"), {
				status: 400,
				code: "bad_request",
			}),
		);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		await queueEnvelopeEditOnDevice(d.device, rename(E1));
		expect(parkedFrom((await d.outbox.all())[0] as never)).toMatchObject({
			reason: "bad_request",
			retryable: false,
		});
	});

	it("a server in trouble is retried and then parked, and Try again resends it as it is", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		const down = () =>
			Object.assign(new Error("internal"), { status: 500, code: "internal" });
		s.budget.updateEnvelope
			.mockRejectedValueOnce(down())
			.mockRejectedValueOnce(down())
			.mockRejectedValueOnce(down())
			.mockRejectedValueOnce(down());
		await queueEnvelopeEditOnDevice(d.device, rename(E1));
		for (let i = 0; i < 3; i++) await flush(d);
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({ state: "conflict", lastError: "internal" });
		expect(parkedFrom(entry as never).retryable).toBe(true);
	});

	it("the retryable reasons are exactly the ones that re-base or the server's own trouble", () => {
		const reasonOf = (lastError: string) =>
			parkedFrom({
				clientId: E1,
				entity: ENVELOPE_UPDATE_ENTITY,
				kind: "update",
				targetId: LANE,
				baseVersion: "4",
				payload: { envelopeId: DINING, name: "x" },
				state: "conflict",
				lastError,
				attempts: 1,
				networkFailures: 0,
				serverErrors: 0,
				createdAt: "",
			} as never).retryable;
		for (const reason of [
			"budget_envelope_changed",
			"chain_lost",
			"no_stamp",
			"expense_changed",
			"idempotency_key_reused",
			PARKED_SERVER_OFF,
			"internal",
		])
			expect([reason, reasonOf(reason)]).toEqual([reason, true]);
		for (const reason of [
			"budget_id_reused",
			"budget_invalid",
			"budget_not_found",
			"budget_no_book",
			"budget_month_closed",
			"bad_request",
			"not_found",
			"no_body",
			"category_parked",
		])
			expect([reason, reasonOf(reason)]).toEqual([reason, false]);
	});
});

describe("the server's flag", () => {
	it("an edit queued under the flag is parked, and nothing sent, once the server drops it; Try again sends it when it is back", async () => {
		const s = server();
		const d = deviceWith(s.api, { envelopeEdits: false });
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		expect(await queueEnvelopeEditOnDevice(d.device, rename(E1))).toMatchObject(
			{
				settled: "parked",
				reason: PARKED_SERVER_OFF,
			},
		);
		expect(s.budget.updateEnvelope).not.toHaveBeenCalled();
		expect(parkedFrom((await d.outbox.all())[0] as never).retryable).toBe(true);
		// The server has the flag again.
		const back = takesWrites(s.api, { envelopeEdits: true });
		await requeueEntry(d.outbox, E1);
		await flushEntries(d.outbox, back, apiTransport(back));
		expect(s.budget.updateEnvelope).toHaveBeenCalledTimes(1);
		expect(await d.outbox.all()).toEqual([]);
	});

	it("other write flags on do not stand in for it: a server with every flag but envelopeEdits parks the entry", async () => {
		const s = server();
		const d = deviceWith(s.api, {
			envelopeEdits: false,
			categoryWrites: true,
			wealthWrites: true,
			budgetMoves: true,
		});
		await d.outbox.enqueue({
			clientId: E1,
			entity: ENVELOPE_TARGET_ENTITY,
			kind: "update",
			targetId: LANE,
			baseVersion: "4",
			payload: target().body,
		});
		await flush(d);
		expect((await d.outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
		expect(s.budget.setTarget).not.toHaveBeenCalled();
	});
});

describe("order against budget movements", () => {
	const movement = (outbox: ReturnType<typeof deviceWith>["outbox"]) =>
		outbox.enqueue({
			clientId: M1,
			entity: "budget",
			kind: "move",
			targetId: `budget:${BOOK}`,
			baseVersion: null,
			payload: {
				id: M1,
				month: 202611,
				from: RENT,
				to: DINING,
				amount: "30000.00",
				kind: "MOVE",
			},
		});

	it("a parked rename does not hold a movement", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.updateEnvelope.mockRejectedValueOnce(
			refusal(400, "budget_invalid"),
		);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		await queueEnvelopeEditOnDevice(d.device, rename(E1));
		await movement(d.outbox);
		expect(await flush(d)).toMatchObject({ sent: 1 });
		expect(s.budget.move).toHaveBeenCalledTimes(1);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([E1]);
	});

	it("a parked set-target holds a movement until it is discarded or sent", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.setTarget.mockRejectedValueOnce(refusal(400, "budget_invalid"));
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(booked(E1, { version: 4 }));
		await queueEnvelopeEditOnDevice(d.device, target(E1));
		await movement(d.outbox);
		expect(await flush(d)).toMatchObject({ sent: 0 });
		expect(s.budget.move).not.toHaveBeenCalled();
		await d.outbox.discard(E1);
		expect(await flush(d)).toMatchObject({ sent: 1 });
		expect(s.budget.move).toHaveBeenCalledTimes(1);
		expect(await d.outbox.all()).toEqual([]);
	});

	it("a queued set-target is ahead of a movement and a queued rename is not: the queue's own rule", () => {
		const move = { entity: "budget" };
		expect(
			waitsForBudgetWrites(move, [{ entity: ENVELOPE_TARGET_ENTITY }]),
		).toBe(true);
		expect(
			waitsForBudgetWrites(move, [{ entity: ENVELOPE_UPDATE_ENTITY }]),
		).toBe(false);
		expect(LEAVES_BUDGET_ALONE.has(ENVELOPE_UPDATE_ENTITY)).toBe(true);
		expect(LEAVES_BUDGET_ALONE.has(ENVELOPE_TARGET_ENTITY)).toBe(false);
	});
});

describe("taking an envelope edit back before it is sent", () => {
	/** One edit queued behind a parked expense, so it never began a send. */
	async function unsent(d: ReturnType<typeof deviceWith>, ops: EnvelopeOp[]) {
		await parkedExpense(d.outbox);
		let previous: string | null = null;
		for (const op of ops) {
			d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
				booked(
					op.body.id,
					previous === null ? { version: 4 } : { after: previous },
					4,
					heldBehindExpense,
				),
			);
			await queueEnvelopeEditOnDevice(d.device, op);
			previous = op.body.id;
		}
	}

	it("is removed from the outbox, with no request", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [target(E1)]);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(d.writes.discardEnvelopeEdit).toHaveBeenCalledWith(E1);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([EXPENSE]);
		expect(s.calls).toEqual([]);
	});

	it("is refused, with the entry kept, while a later edit of the same envelope is chained on it: undo the newer one first", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [target(E1), rename(E2)]);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("newer_first");
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([
			EXPENSE,
			E1,
			E2,
		]);
		// The newer one goes first, then the older.
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E2 }),
		).toBe("undone");
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(s.calls).toEqual([]);
	});

	it("is refused, with no request, while a later queued movement depends on a set-target", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [target(E1)]);
		d.writes.discardEnvelopeEdit.mockResolvedValueOnce({
			kind: "dependent",
			entries: [M1],
		} as never);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("failed");
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([
			EXPENSE,
			E1,
		]);
		expect(s.calls).toEqual([]);
	});

	it("an edit of another envelope is not a later edit of this one", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [target(E1)]);
		await d.outbox.enqueue({
			clientId: E3,
			entity: ENVELOPE_UPDATE_ENTITY,
			kind: "update",
			targetId: `envelope:${RENT}`,
			baseVersion: "2",
			payload: { envelopeId: RENT, name: "Rent" },
		});
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
	});
});

describe("taking an envelope edit back after it is sent", () => {
	/** Each edit is sent before the next is booked, so the next rests on the version the last answer named (4, then 5, ...). */
	async function sentEdits(
		d: ReturnType<typeof deviceWith>,
		ops: [EnvelopeOp, ...EnvelopeOp[]],
	) {
		let version = 4;
		for (const op of ops) {
			d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
				booked(op.body.id, { version }, version),
			);
			await queueEnvelopeEditOnDevice(d.device, op);
			version += 1;
		}
	}
	const undoCalls = (s: ReturnType<typeof server>) =>
		s.budget.undoChange.mock.calls as unknown as [
			{ id: string; expectedVersion: number },
			{ context: { idempotencyKey: string } },
		][];

	it("goes to the server by the change id with the version the device knows, under a key of its own", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		// The pulled row has not caught up with the ack: what the device last heard is the answer.
		d.writes.overlayEnvelope.mockResolvedValue({ version: 4 });
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(undoCalls(s)[0]?.[0]).toEqual({ id: E1, expectedVersion: 5 });
		expect(undoCalls(s)[0]?.[1].context.idempotencyKey).toBe(`${E1}-undo-1`);
		expect(await d.outbox.acked()).toEqual([]);
	});

	it("names the latest version the device knows, not the edit's own answer: after a newer edit was undone, the undo's answer is the version", async () => {
		// E1 answered 5, E2 answered 6, the undo of E2 answered 7.
		const s = server([5, 6, 7]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1), regroup(E2)]);
		d.writes.overlayEnvelope.mockResolvedValue({ version: 4 });
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E2 }),
		).toBe("undone");
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(undoCalls(s).map((c) => [c[0].id, c[0].expectedVersion])).toEqual([
			[E2, 6],
			// Not E1's own 5: the undo of E2 moved the envelope to 7.
			[E1, 7],
		]);
	});

	it("reads a newer pulled version over the overlay too, and after a restart the overlay is what is left", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		forgetUndoTokens();
		// A restart: nothing is kept in memory; the overlay lays the ack over the pulled row.
		d.writes.overlayEnvelope.mockResolvedValue({ version: 5 });
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(undoCalls(s)[0]?.[0]).toEqual({ id: E1, expectedVersion: 5 });
		expect(s.budget.undoChange).toHaveBeenCalledTimes(1);
	});

	it("with no version known anywhere nothing is sent unguarded", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		forgetUndoTokens();
		d.writes.overlayEnvelope.mockResolvedValue(null);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("failed");
		expect(s.budget.undoChange).not.toHaveBeenCalled();
	});

	it("is refused locally, with no request, while a later edit of the same envelope is sent and not undone", async () => {
		const s = server([5, 6]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1), regroup(E2)]);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("newer_first");
		expect(s.budget.undoChange).not.toHaveBeenCalled();
		expect((await d.outbox.acked()).map((e) => e.clientId)).toEqual([E1, E2]);
	});

	it("is refused locally while a later edit of the same envelope is still queued", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		await parkedExpense(d.outbox);
		d.writes.bookEnvelopeEdit.mockResolvedValueOnce(
			booked(E2, { after: E1 }, 5, heldBehindExpense),
		);
		await queueEnvelopeEditOnDevice(d.device, regroup(E2));
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("newer_first");
		expect(s.budget.undoChange).not.toHaveBeenCalled();
	});

	it("the server's own newer-first answer is the caller's reason too, and the edit stays", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		// Another device's edit sits on top: the outbox cannot know, the server does.
		s.budget.undoChange.mockRejectedValueOnce(
			refusal(400, "budget_undo_newer_first"),
		);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("newer_first");
		expect((await d.outbox.acked()).map((e) => e.clientId)).toEqual([E1]);
	});

	it("another refusal of the undo (the envelope moved) is a plain failure, and the edit stays", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		s.budget.undoChange.mockRejectedValueOnce(
			refusal(409, "budget_envelope_changed"),
		);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("failed");
		expect((await d.outbox.acked()).map((e) => e.clientId)).toEqual([E1]);
	});

	it("an edit the server already took back is a done undo", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		s.budget.undoChange.mockRejectedValueOnce(
			refusal(409, "budget_already_undone"),
		);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(await d.outbox.acked()).toEqual([]);
	});

	it("a lost answer to an undo is retried under a new key, and the generation is raised before the request leaves", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		s.budget.undoChange.mockRejectedValueOnce(
			new Error("Network request failed"),
		);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("failed");
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(undoCalls(s).map((c) => c[1].context.idempotencyKey)).toEqual([
			`${E1}-undo-1`,
			`${E1}-undo-2`,
		]);
	});

	it("after a restart (no token kept in memory) a sent edit is still undone, from its acked entry", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [target(E1)]);
		forgetUndoTokens();
		expect(undoFor(E1)).toBeUndefined();
		d.writes.overlayEnvelope.mockResolvedValue({ version: 5 });
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("undone");
		expect(undoCalls(s)[0]?.[0].id).toBe(E1);
		expect(await d.outbox.acked()).toEqual([]);
	});

	it("once a pull has retired the acked entry nothing is left to undo from: it answers failed and sends nothing", async () => {
		const s = server([5]);
		const d = deviceWith(s.api);
		await sentEdits(d, [rename(E1)]);
		forgetUndoTokens();
		await d.outbox.retire([E1]);
		expect(
			await undoEnvelopeEditOnDevice({ device: d.device, clientId: E1 }),
		).toBe("failed");
		expect(s.budget.undoChange).not.toHaveBeenCalled();
	});
});

describe("rules written in two places", () => {
	it("the wire's entity names are the engine's, and each kind of edit is queued under its engine entity", () => {
		expect(ENVELOPE_TARGET_ENTITY).toBe(ENGINE_TARGET_ENTITY);
		expect(ENVELOPE_UPDATE_ENTITY).toBe(ENGINE_UPDATE_ENTITY);
		for (const op of [target(), rename(), regroup()]) {
			expect(envelopeEntityOf(op)).toBe(engineEntityOf(op));
			// The entry's client id is the change id the engine's booking names.
			expect(op.body.id).toBe(envelopeClientIdOf(op));
		}
	});

	it("the phone's list of writes that leave the budget alone is the engine's", () => {
		expect([...LEAVES_BUDGET_ALONE].sort()).toEqual(
			[...ENGINE_LEAVES_BUDGET_ALONE].sort(),
		);
	});
});

describe("envelopeEditsAhead: what a write only the server can take waits for", () => {
	const OTHER = "d1000000-0000-4000-8000-000000000009";
	const queueFor = (
		d: ReturnType<typeof deviceWith>,
		id: string,
		env: string,
	) =>
		d.outbox.enqueue({
			clientId: id,
			entity: ENVELOPE_UPDATE_ENTITY,
			kind: "update",
			targetId: `envelope:${env}`,
			baseVersion: "4",
			payload: { id, envelopeId: env, name: "x" },
		} as never);

	it("is null with nothing queued, and for an envelope no edit names", async () => {
		const d = deviceWith(server().api);
		expect(await envelopeEditsAhead(d.outbox, [DINING])).toBeNull();
		await queueFor(d, E1, OTHER);
		expect(await envelopeEditsAhead(d.outbox, [DINING, RENT])).toBeNull();
	});

	it("is busy for a queued edit of any envelope named, and blocked once it is parked, naming the envelope", async () => {
		const d = deviceWith(server().api);
		await queueFor(d, E1, RENT);
		expect(await envelopeEditsAhead(d.outbox, [DINING, RENT])).toEqual({
			kind: "busy",
			envelopeId: RENT,
		});
		await d.outbox.markConflict(E1, "refused");
		expect(await envelopeEditsAhead(d.outbox, [DINING, RENT])).toEqual({
			kind: "blocked",
			envelopeId: RENT,
		});
	});

	it("a parked edit wins over a queued one, and an acked edit holds nothing", async () => {
		const d = deviceWith(server().api);
		await queueFor(d, E1, DINING);
		await queueFor(d, E2, RENT);
		await d.outbox.markConflict(E2, "refused");
		expect(await envelopeEditsAhead(d.outbox, [DINING, RENT])).toEqual({
			kind: "blocked",
			envelopeId: RENT,
		});
		await d.outbox.discard(E2);
		await d.outbox.discard(E1);
		expect(await envelopeEditsAhead(d.outbox, [DINING, RENT])).toBeNull();
	});
});
