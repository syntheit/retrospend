/**
 * M7 tranche 2 PR0: undoChange, a reused change id (assertNewChange,
 * envelope-change.ts:83-93) and the v1 idempotency replay, as they behave
 * today for setTarget and updateEnvelope, over v1
 * (POST /budget/changes/{id}/undo, POST /budget/undo with the token) and tRPC
 * (envelope.undoChange). Tests only; no production behavior changes here.
 *
 * World: the movement files' ARS book with Dining's spending, month 202611,
 * clock Nov 14 (the fake clock is fixed, so "now" below is
 * 2026-11-14T15:00:00.000Z). By hand:
 *   - An undo of an edit that moved no money answers no movements and no
 *     envelopes, To assign 100_000_000 before and after, the edit's id, its
 *     kind and its envelope.
 *   - Only the newest edit of an envelope can be undone: any later edit of
 *     the same envelope (any kind) that is not itself undone blocks it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setStyleMutation } from "~/server/services/envelope/book.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import {
	changeRows,
	type EditOutcome,
	type EditWire,
	envelopeRow,
	ok,
	refused,
	says,
	trpcEditWire,
	v1EditWire,
} from "./edit-characterization-fixture";
import { mobileFrom, uuid } from "./fixtures";
import {
	arsWorld,
	installRates,
	NOW,
	type World,
} from "./movement-characterization-fixture";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const ars = (minor: number) => ({ minor, currency: "ARS" });
const DAY = 24 * 60 * 60 * 1000;

let n = 0;
const nextIp = () => `203.0.113.${100 + (n++ % 100)}`;
async function setup(kind: "v1" | "trpc") {
	const w = await arsWorld();
	const wire: EditWire =
		kind === "v1" ? v1EditWire(w, mobileFrom(nextIp())) : trpcEditWire(w);
	return { w, wire };
}

const rename = (w: World, name: string, envelope = "Dining") => ({
	id: uuid(),
	envelopeId: w.ids[envelope] as string,
	name,
});

const bill = (w: World, envelope = "Rent") => ({
	id: uuid(),
	envelopeId: w.ids[envelope] as string,
	kind: "BILL" as const,
	target: {
		kind: "BILL" as const,
		amountMinor: 1_200_000,
		dueDate: "2026-12-20",
		repeat: "MONTHLY" as const,
	},
});

/**
 * The clock is faked, so every row of a test gets one createdAt, and the
 * newer-than check (envelope-change.ts newerChanges: createdAt greater than the
 * edit's) cannot tell two edits apart. A test that needs "later" moves the
 * clock a second first.
 */
const tick = () => vi.setSystemTime(new Date(Date.now() + 1000));

const NOTHING_UNDONE = {
	movements: [],
	envelopes: [],
	toAssign: { before: ars(100_000_000), after: ars(100_000_000) },
};

/** A refusal as the wire sends it: v1's problem body (its stable keys), tRPC's code, message, cause and problem reason. */
function wireOf(o: EditOutcome) {
	const r = refused(o);
	if (r.body.formatted === undefined) {
		expect(Object.keys(r.body).sort()).toEqual([
			"code",
			"detail",
			"reason",
			"status",
			"title",
			"type",
		]);
		return {
			status: r.status,
			code: r.code,
			reason: String(r.body.reason),
			message: String(r.body.detail),
		};
	}
	const b = r.body as {
		message: string;
		cause: { code: string };
		formatted: { data: { problem: unknown } };
	};
	return {
		status: r.status,
		code: r.code,
		reason: String(b.formatted.data.problem),
		message: b.message,
		cause: b.cause.code,
	};
}

/** What a wire answers to each refusal below: [v1, tRPC]. */
const REFUSED = {
	reused: [
		{
			status: 409,
			code: "conflict",
			reason: "budget_id_reused",
			message: "that id was already used for another change",
		},
		{
			status: 409,
			code: "CONFLICT",
			reason: "budget_id_reused",
			message: "that id was already used for another change",
			cause: "ID_REUSED",
		},
	],
	// PR1: the newest-only refusal has a reason of its own (it answered budget_invalid); the 400 is what it was.
	newerFirst: [
		{
			status: 400,
			code: "bad_request",
			reason: "budget_undo_newer_first",
			message: "undo the newer change to this envelope first",
		},
		{
			status: 400,
			code: "BAD_REQUEST",
			reason: "budget_undo_newer_first",
			message: "undo the newer change to this envelope first",
			cause: "UNDO_NEWER_FIRST",
		},
	],
	// A change that moved the envelope since the version the caller read.
	changed: [
		{
			status: 409,
			code: "conflict",
			reason: "budget_envelope_changed",
			message: "this envelope changed since you read it",
		},
		{
			status: 409,
			code: "CONFLICT",
			reason: "budget_envelope_changed",
			message: "this envelope changed since you read it",
			cause: "ENVELOPE_CHANGED",
		},
	],
	alreadyUndone: [
		{
			status: 409,
			code: "conflict",
			reason: "budget_already_undone",
			message: "that change was already undone",
		},
		{
			status: 409,
			code: "CONFLICT",
			reason: "budget_already_undone",
			message: "that change was already undone",
			cause: "ALREADY_UNDONE",
		},
	],
	notFound: [
		{
			status: 404,
			code: "not_found",
			reason: "budget_not_found",
			message: "no such change",
		},
		{
			status: 404,
			code: "NOT_FOUND",
			reason: "budget_not_found",
			message: "no such change",
			cause: "NOT_FOUND",
		},
	],
} as const;
const expected = (kind: "v1" | "trpc", r: keyof typeof REFUSED) =>
	REFUSED[r][kind === "v1" ? 0 : 1];

describe.each(["v1", "trpc"] as const)("undoChange over %s", (kind) => {
	it("undoes a rename and a regroup together: name, group and order come back", async () => {
		const { w, wire } = await setup(kind);
		const groups = await adminDb.envelopeGroup.findMany({
			where: { bookId: w.bookId },
		});
		const bills = groups.find((g) => g.name === "Bills")?.id as string;
		const spending = groups.find((g) => g.name === "Spending")?.id as string;
		const edit = { ...rename(w, "Eating out"), groupId: bills };
		ok(await wire.updateEnvelope(edit));
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Eating out",
			groupId: bills,
			sortOrder: 3,
		});
		const done = ok(await wire.undoChange({ id: edit.id }));
		expect(done.result).toEqual({
			...NOTHING_UNDONE,
			changeId: edit.id,
			kind: "UPDATE",
			envelopeId: w.ids.Dining,
			// Rename and regroup are one step (1); the undo writes name, group and order back in one statement (2).
			version: 2,
		});
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Dining",
			groupId: spending,
			sortOrder: 1,
		});
		expect((await changeRows(w)).map((r) => [r.id, r.undoneAt])).toEqual([
			[edit.id, NOW],
		]);
	});

	it("undoes a target: every column and the leftover rule come back as stored; a second undo is ALREADY_UNDONE", async () => {
		const { w, wire } = await setup(kind);
		await adminDb.envelope.update({
			where: { id: w.ids.Rent as string },
			data: { leftoverRule: "SWEEP", leftoverSweepToId: w.ids.Dining },
		});
		const before = await envelopeRow(w, "Rent");
		const edit = bill(w);
		ok(await wire.setTarget(edit));
		expect(await envelopeRow(w, "Rent")).toMatchObject({ kind: "BILL" });
		const done = ok(await wire.undoChange({ id: edit.id }));
		expect(done.result).toEqual({
			...NOTHING_UNDONE,
			changeId: edit.id,
			kind: "SET_TARGET",
			envelopeId: w.ids.Rent,
			// The sweep set up above is 1, the bill 2, the undo 3.
			version: 3,
		});
		const after = await envelopeRow(w, "Rent");
		expect(after).toMatchObject({
			kind: "MONTHLY",
			targetMode: "SET_ASIDE",
			targetStartMonth: 202611,
			targetDueDate: null,
			targetRepeat: null,
			leftoverRule: "SWEEP",
			leftoverSweepToId: w.ids.Dining,
		});
		expect(after.targetAmount?.toString()).toBe(
			before.targetAmount?.toString(),
		);
		expect(wireOf(await wire.undoChange({ id: edit.id }))).toEqual(
			expected(kind, "alreadyUndone"),
		);
	});

	it("an unknown change id is NOT_FOUND on both wires", async () => {
		const { wire } = await setup(kind);
		expect(wireOf(await wire.undoChange({ id: "no-such-change" }))).toEqual(
			expected(kind, "notFound"),
		);
	});

	it("newest first: any later edit of the same envelope blocks the older undo, of either kind; another envelope's edit does not", async () => {
		const { w, wire } = await setup(kind);
		const target = bill(w, "Rent");
		const renameRent = rename(w, "Housing", "Rent");
		const renameDining = rename(w, "Eating out");
		ok(await wire.setTarget(target));
		tick();
		ok(await wire.updateEnvelope(renameRent));
		tick();
		ok(await wire.updateEnvelope(renameDining));
		// The target edit has a newer rename of the same envelope.
		expect(wireOf(await wire.undoChange({ id: target.id }))).toEqual(
			expected(kind, "newerFirst"),
		);
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "BILL",
			name: "Housing",
		});
		// Dining's rename is the newest of Dining: Rent's later edits do not matter to it, nor its to Rent's.
		ok(await wire.undoChange({ id: renameDining.id }));
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Dining" });
		ok(await wire.undoChange({ id: renameRent.id }));
		ok(await wire.undoChange({ id: target.id }));
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "MONTHLY",
			name: "Rent",
		});
	});

	it("an edit that was itself undone no longer blocks the older one", async () => {
		const { w, wire } = await setup(kind);
		const first = rename(w, "Eating out");
		const second = rename(w, "Cafe");
		ok(await wire.updateEnvelope(first));
		tick();
		ok(await wire.updateEnvelope(second));
		expect(wireOf(await wire.undoChange({ id: first.id }))).toEqual(
			expected(kind, "newerFirst"),
		);
		ok(await wire.undoChange({ id: second.id }));
		ok(await wire.undoChange({ id: first.id }));
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Dining" });
	});

	it("two edits made in the same millisecond keep their order: the older undo is refused until the newer one is undone (PR1 flipped the PR0 hole)", async () => {
		const { w, wire } = await setup(kind);
		const first = rename(w, "Eating out");
		const second = rename(w, "Cafe");
		ok(await wire.updateEnvelope(first));
		// No tick: the clock is frozen, so both edits ask for the same createdAt.
		ok(await wire.updateEnvelope(second));
		const stamps = await changeRows(w);
		// The log stamps the second one millisecond after the first, so the order is stored, not guessed.
		expect(stamps.map((r) => [r.id, r.createdAt.getTime()])).toEqual([
			[first.id, NOW.getTime()],
			[second.id, NOW.getTime() + 1],
		]);
		expect(wireOf(await wire.undoChange({ id: first.id }))).toEqual(
			expected(kind, "newerFirst"),
		);
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Cafe" });
		ok(await wire.undoChange({ id: second.id }));
		ok(await wire.undoChange({ id: first.id }));
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Dining" });
	});

	it("three edits in one millisecond are ordered by arrival, whatever their ids sort as", async () => {
		const { w, wire } = await setup(kind);
		// Ids chosen so that sorting by id would run the other way.
		const ids = ["ffffffff", "88888888", "00000000"].map(
			(head) => `${head}${uuid().slice(8)}`,
		);
		for (const [i, id] of ids.entries())
			ok(
				await wire.updateEnvelope({
					id,
					envelopeId: w.ids.Dining as string,
					name: `Name ${i}`,
				}),
			);
		expect((await changeRows(w)).map((r) => r.createdAt.getTime())).toEqual([
			NOW.getTime(),
			NOW.getTime() + 1,
			NOW.getTime() + 2,
		]);
		for (const id of ids.slice(0, 2))
			expect(wireOf(await wire.undoChange({ id }))).toEqual(
				expected(kind, "newerFirst"),
			);
		for (const id of [...ids].reverse()) ok(await wire.undoChange({ id }));
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Dining" });
	});

	/** Dining: a target edit, then a style switch to Limits that logs no change but flips the leftover rule (carry to return). */
	async function targetThenLimits(w: World, wire: EditWire) {
		const edit = {
			id: uuid(),
			envelopeId: w.ids.Dining as string,
			kind: "MONTHLY" as const,
			target: {
				kind: "MONTHLY" as const,
				amountMinor: 30_000,
				mode: "REFILL" as const,
				cadence: "MONTH" as const,
			},
		};
		const done = ok(await wire.setTarget(edit));
		// New amount: version 1.
		expect(done.result.version).toBe(1);
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "CARRY",
			version: 1,
		});
		await forUser(w.userId).apply(setStyleMutation, {
			id: uuid(),
			style: "LIMITS",
			leftovers: "STYLE_DEFAULT",
		});
		// The switch logs no change row but moves the rule: version 2.
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
			version: 2,
		});
		expect(await changeRows(w)).toHaveLength(1);
		return edit;
	}

	it("an undo that names the version it read is refused when a later target write that logged no change moved it (a style switch to Limits), and nothing changes", async () => {
		const { w, wire } = await setup(kind);
		const edit = await targetThenLimits(w, wire);
		// The device read version 1 (the edit's answer); the switch made it 2.
		expect(
			wireOf(await wire.undoChange({ id: edit.id, expectedVersion: 1 })),
		).toEqual(expected(kind, "changed"));
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "RETURN",
			version: 2,
		});
		expect(
			(await changeRows(w)).map((r) => [r.id, r.undoneAt]),
		).toEqual([[edit.id, null]]);
		// Reading the envelope again (version 2) and asking again goes ahead: the undo writes carry back, now on purpose.
		const done = ok(await wire.undoChange({ id: edit.id, expectedVersion: 2 }));
		expect(done.result.version).toBe(3);
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "CARRY",
			version: 3,
		});
	});

	it("an undo that names no version still goes ahead over that write (an online caller is unchanged: the guard is the device's)", async () => {
		const { w, wire } = await setup(kind);
		const edit = await targetThenLimits(w, wire);
		ok(await wire.undoChange({ id: edit.id }));
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			leftoverRule: "CARRY",
		});
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			leftoverRule: "RETURN",
		});
	});
});

describe.each(["v1", "trpc"] as const)("a reused change id over %s", (kind) => {
	it("the same id again is ID_REUSED (409), whatever else differs, and writes nothing", async () => {
		const { w, wire } = await setup(kind);
		const first = rename(w, "Eating out");
		ok(await wire.updateEnvelope(first));
		// Same content, other content, other kind: the id space is the change log's.
		const again = await wire.updateEnvelope(first);
		expect(wireOf(again)).toEqual(expected(kind, "reused"));
		expect(says(again)).toBe("that id was already used for another change");
		expect(
			wireOf(await wire.updateEnvelope({ ...first, name: "Cafe" })),
		).toEqual(expected(kind, "reused"));
		expect(wireOf(await wire.setTarget({ ...bill(w), id: first.id }))).toEqual(
			expected(kind, "reused"),
		);
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Eating out",
		});
		expect(await envelopeRow(w, "Rent")).toMatchObject({ kind: "MONTHLY" });
		expect((await changeRows(w)).map((r) => r.id)).toEqual([first.id]);
	});

	it("an undone edit's id stays used", async () => {
		const { w, wire } = await setup(kind);
		const first = rename(w, "Eating out");
		ok(await wire.updateEnvelope(first));
		ok(await wire.undoChange({ id: first.id }));
		expect(wireOf(await wire.updateEnvelope(first))).toEqual(
			expected(kind, "reused"),
		);
		expect(await envelopeRow(w, "Dining")).toMatchObject({ name: "Dining" });
	});

	it("the id is checked after the group and the target: an unknown group or a bad target answers first", async () => {
		const { w, wire } = await setup(kind);
		const first = rename(w, "Eating out");
		ok(await wire.updateEnvelope(first));
		const group = refused(
			await wire.updateEnvelope({ ...first, groupId: "no-such-group" }),
		);
		expect(says(group)).toBe("no such group");
		const target = refused(
			await wire.setTarget({
				...bill(w, "Spending"),
				id: first.id,
			}),
		);
		expect(says(target)).toBe(
			"Everything else is a Monthly or No target envelope",
		);
	});
});

describe("v1 idempotency replay of an envelope edit", () => {
	it("the same key and body inside 24 h replays the first answer and writes nothing; another body is idempotency_key_reused (422)", async () => {
		const w = await arsWorld();
		let key = "replay-first";
		const wire = v1EditWire(w, mobileFrom(nextIp()), () => key);
		const edit = rename(w, "Eating out");
		const first = ok(await wire.updateEnvelope(edit));
		expect(first.replayed).toBe(false);
		const again = ok(await wire.updateEnvelope(edit));
		expect(again.replayed).toBe(true);
		expect(again.result).toEqual(first.result);
		expect(again.undo).toEqual(first.undo);
		expect((await changeRows(w)).map((r) => r.id)).toEqual([edit.id]);
		// The same key for a different request is refused, not replayed.
		const other = refused(await wire.updateEnvelope({ ...edit, name: "Cafe" }));
		expect(other.status).toBe(422);
		expect(other.code).toBe("idempotency_key_reused");
		// Another key with the same id is the engine's refusal, not a replay.
		key = "replay-second";
		expect(wireOf(await wire.updateEnvelope(edit))).toEqual(
			expected("v1", "reused"),
		);
		expect(await envelopeRow(w, "Dining")).toMatchObject({
			name: "Eating out",
		});
	});

	it("a setTarget replays the same way", async () => {
		const w = await arsWorld();
		const wire = v1EditWire(w, mobileFrom(nextIp()), () => "replay-target");
		const edit = bill(w);
		const first = ok(await wire.setTarget(edit));
		const again = ok(await wire.setTarget(edit));
		expect(again.replayed).toBe(true);
		expect(again.result).toEqual(first.result);
		expect((await changeRows(w)).map((r) => r.id)).toEqual([edit.id]);
	});

	it("the stored answer is good for 24 h to the millisecond; after that a retry of an edit that landed is ID_REUSED", async () => {
		const w = await arsWorld();
		const wire = v1EditWire(w, mobileFrom(nextIp()), () => "replay-window");
		const edit = rename(w, "Eating out");
		try {
			const first = ok(await wire.updateEnvelope(edit));
			expect(first.replayed).toBe(false);
			// One millisecond short of the expiry: still a replay.
			vi.setSystemTime(new Date(NOW.getTime() + DAY - 1));
			const inside = ok(await wire.updateEnvelope(edit));
			expect(inside.replayed).toBe(true);
			expect(inside.result).toEqual(first.result);
			// At 24 h the key is expired (expiresAt <= now): the retry runs again and meets its own change row.
			vi.setSystemTime(new Date(NOW.getTime() + DAY));
			expect(wireOf(await wire.updateEnvelope(edit))).toEqual(
				expected("v1", "reused"),
			);
			// The edit did land once and only once.
			expect((await changeRows(w)).map((r) => r.id)).toEqual([edit.id]);
			expect(await envelopeRow(w, "Dining")).toMatchObject({
				name: "Eating out",
			});
		} finally {
			vi.setSystemTime(NOW);
		}
	});
});

describe("v1 undo token of an envelope edit", () => {
	it("undoes a target once; a later edit of the envelope makes it a stale 409 (budget_undo_newer_first), where the direct route says 400 with the same reason", async () => {
		const w = await arsWorld();
		const wire = v1EditWire(w, mobileFrom(nextIp()));
		const edit = bill(w);
		const first = ok(await wire.setTarget(edit));
		tick();
		const renamed = ok(await wire.updateEnvelope(rename(w, "Housing", "Rent")));
		const stale = refused(await wire.undoToken(first.undo));
		expect(stale.status).toBe(409);
		expect(stale.code).toBe("conflict");
		expect(stale.body.reason).toBe("budget_undo_newer_first");
		expect(says(stale)).toBe("undo the newer change to this envelope first");
		expect(await envelopeRow(w, "Rent")).toMatchObject({ kind: "BILL" });
		ok(await wire.undoToken(renamed.undo));
		const done = ok(await wire.undoToken(first.undo));
		// The token route wraps the undo's own answer in the inverse call it ran.
		expect(done.result).toEqual({
			kind: "change.undo",
			result: {
				...NOTHING_UNDONE,
				changeId: edit.id,
				kind: "SET_TARGET",
				envelopeId: w.ids.Rent,
				// The bill is 1, the rename 2, the rename's undo 3, this undo 4.
				version: 4,
			},
		});
		expect(await envelopeRow(w, "Rent")).toMatchObject({
			kind: "MONTHLY",
			name: "Rent",
		});
		// Used once: the token layer says so before the engine is asked (no budget reason).
		const twice = refused(await wire.undoToken(first.undo));
		expect(twice.status).toBe(409);
		expect(says(twice)).toBe("This undo was already used");
	});
});
