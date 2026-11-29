/**
 * The gate, the chain and the typed answer of a device envelope edit
 * (movement-gate.ts, envelope-book.ts, envelope-discard.ts), over the movement
 * world (movement-test-world.ts: ARS, clock 2026-11-14T15:00Z, month 202611,
 * Rent, Dining and Spending in the Bills group; the rows' version is 0 unless a
 * test says another).
 *
 * The version an edit is based on, by hand:
 *   Rent stored at version 7, nothing queued:  base { version: 7 }
 *   a queued rename of Rent (placeholder 8):   a second edit is based on that
 *     entry ({ after }), never on 8, and a stale version it was given is not
 *     compared (the chain decides at send)
 *   a rename acked at 9, not pulled yet:       the overlay holds 9, base { version: 9 }
 */
import { BUDGET_REASON_OF } from "@retrospend/api-contract/errors";
import { describe, expect, it, vi } from "vitest";
import { deviceMonthView } from "../budget-figures";
import {
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
	envelopeLane,
} from "../envelope-edit-local";
import { MemoryStore } from "../memory-store";
import {
	movementRow,
	movementWorld,
	NOW,
	THIS,
	USER,
	type WorldOptions,
} from "../movement-test-world";
import type { TableRows } from "../port";
import { createDeviceEngine } from "./engine";
import {
	answerEnvelopeEdit,
	type EnvelopeAnswer,
	type EnvelopeOp,
	envelopeEntityOf,
	followedBy,
} from "./envelope-book";
import { discardEnvelopeEdit } from "./envelope-discard";
import { viewOfEdit } from "./envelope-edit-view";
import { fakeDeviceApi } from "./fake-api";
import {
	aheadOf,
	bookGate,
	LEAVES_BUDGET_ALONE,
	movementGate,
} from "./movement-gate";
import { type PendingEntry, type PendingSource, readOverlaid } from "./pending";
import { envelopeSeenOf } from "./rebase";

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WHO = { userId: USER, now: NOW };
const OPEN = { feature: true, engineReady: true };

type Rows = ReturnType<typeof movementWorld>;

/** The world with `edit` applied to its rows, and a second group to move envelopes to. */
function world(o: WorldOptions = {}, edit?: (rows: Rows) => void): Rows {
	const rows = movementWorld(o);
	rows.envelopeGroups.push({
		...rows.envelopeGroups[0],
		id: "spending-group",
		sortOrder: 1,
	} as TableRows["envelopeGroups"]);
	edit?.(rows);
	return rows;
}

const withVersion = (id: string, version: number) => (rows: Rows) => {
	rows.envelopes = rows.envelopes.map((e) =>
		e.id === id ? { ...e, version } : e,
	);
};

const target = (
	n: number,
	envelopeId = "rent",
	o: { expectedVersion?: number; amount?: string } = {},
): EnvelopeOp => ({
	kind: "setTarget",
	body: {
		id: ID(n),
		envelopeId,
		kind: "MONTHLY",
		target: {
			kind: "MONTHLY",
			amount: o.amount ?? "600.00",
			mode: "REFILL",
			cadence: "MONTH",
		},
		...(o.expectedVersion === undefined
			? {}
			: { expectedVersion: o.expectedVersion }),
	},
});

const bill = (
	n: number,
	t: { templateId: string } | { liabilityId: string },
	envelopeId = "rent",
): EnvelopeOp => ({
	kind: "setTarget",
	body: {
		id: ID(n),
		envelopeId,
		kind: "BILL",
		target:
			"templateId" in t
				? { kind: "BILL_TEMPLATE", templateId: t.templateId }
				: { kind: "BILL_LIABILITY", liabilityId: t.liabilityId },
	},
});

const rename = (
	n: number,
	name: string,
	envelopeId = "rent",
	expectedVersion?: number,
): EnvelopeOp => ({
	kind: "updateEnvelope",
	body: {
		id: ID(n),
		envelopeId,
		name,
		...(expectedVersion === undefined ? {} : { expectedVersion }),
	},
});

const regroup = (
	n: number,
	groupId: string,
	envelopeId = "rent",
): EnvelopeOp => ({
	kind: "updateEnvelope",
	body: { id: ID(n), envelopeId, groupId },
});

const entry = (
	clientId: string,
	o: Partial<PendingEntry> = {},
): PendingEntry => ({
	clientId,
	entity: "expenses",
	targetId: clientId,
	payload: {},
	bookedAt: NOW.getTime(),
	changes: [],
	changed: [],
	parked: false,
	...o,
});

const answer = (
	op: EnvelopeOp,
	o: {
		rows?: Rows;
		world?: WorldOptions;
		entries?: PendingEntry[];
		feature?: boolean;
		engineReady?: boolean;
	} = {},
): Promise<EnvelopeAnswer> =>
	answerEnvelopeEdit(
		{
			store: new MemoryStore({ rows: o.rows ?? world(o.world) }),
			entries: o.entries ?? [],
			settledPull: 1,
			engineReady: o.engineReady ?? true,
			feature: o.feature ?? true,
			...WHO,
		},
		op,
	);

/** The entry the phone queues for a booked edit: its lane, its entity and the rows the booking kept. */
function queued(
	op: EnvelopeOp,
	booked: Extract<EnvelopeAnswer, { kind: "booked" }>,
	o: Partial<PendingEntry> = {},
): PendingEntry {
	return entry(op.body.id, {
		entity: envelopeEntityOf(op),
		targetId: envelopeLane(op.body.envelopeId),
		changes: booked.booked.changes,
		changed: booked.booked.changed,
		...o,
	});
}

async function book(
	op: EnvelopeOp,
	o: Parameters<typeof answer>[1] = {},
	entryOver: Partial<PendingEntry> = {},
) {
	const got = await answer(op, o);
	if (got.kind !== "booked") throw new Error(JSON.stringify(got));
	return { got, entry: queued(op, got, entryOver) };
}

describe("the gate: a target is gated as a movement, a rename or a regroup only by a readable book", () => {
	const why = async (
		g: ReturnType<typeof movementGate> | ReturnType<typeof bookGate>,
	) => {
		const r = await g;
		return r.open ? "open" : r.why;
	};
	const gates = (
		o: WorldOptions = {},
		on = OPEN,
		edit?: (rows: Rows) => void,
	) => {
		const store = new MemoryStore({ rows: world(o, edit) });
		return {
			target: why(movementGate(store, WHO, on)),
			update: why(bookGate(store, WHO, on)),
		};
	};

	it("is open for both when every condition holds", async () => {
		const g = gates();
		expect(await g.target).toBe("open");
		expect(await g.update).toBe("open");
	});

	it("the feature flag off, an engine that is not whole, a budget that cannot be read: both stay online", async () => {
		for (const [on, edit, want] of [
			[{ ...OPEN, feature: false }, undefined, "feature_off"],
			[{ ...OPEN, engineReady: false }, undefined, "engine_not_ready"],
			[
				OPEN,
				(rows: Rows) => {
					rows.budgetSnapshot = [];
				},
				"budget_not_ready",
			],
		] as const) {
			const g = gates({}, on, edit);
			expect(await g.target).toBe(want);
			expect(await g.update).toBe(want);
		}
		const unreadable = gates({ style: "FROM_THE_FUTURE" });
		expect(await unreadable.target).toBe("budget_unreadable");
		expect(await unreadable.update).toBe("budget_unreadable");
	});

	it("a Limits book keeps a target online and lets a rename in", async () => {
		const g = gates({ style: "LIMITS" });
		expect(await g.target).toBe("limits");
		expect(await g.update).toBe("open");
	});

	it("a paused book keeps a target online and lets a rename in", async () => {
		const g = gates({ pausedAt: NOW });
		expect(await g.target).toBe("paused");
		expect(await g.update).toBe("open");
	});

	it("a month turn whose previous close has not arrived keeps a target online and lets a rename in; the close on the device opens it", async () => {
		const open = gates({ startedLastMonth: true });
		expect(await open.target).toBe("month_not_closed");
		expect(await open.update).toBe("open");
		const closed = gates({ startedLastMonth: true, closed: true });
		expect(await closed.target).toBe("open");
	});

	it("answers an edit online when the gate is shut and nothing waits, with the reason", async () => {
		expect(await answer(target(1), { world: { style: "LIMITS" } })).toEqual({
			kind: "online",
			why: "limits",
		});
		expect(await answer(target(1), { world: { pausedAt: NOW } })).toEqual({
			kind: "online",
			why: "paused",
		});
		expect(
			await answer(target(1), { world: { startedLastMonth: true } }),
		).toEqual({ kind: "online", why: "month_not_closed" });
		expect(await answer(rename(1, "Rent 2"), { feature: false })).toEqual({
			kind: "online",
			why: "feature_off",
		});
	});

	it("books a rename in a Limits book, a paused one and across a month turn: it moves no figure", async () => {
		for (const w of [
			{ style: "LIMITS" },
			{ pausedAt: NOW },
			{ startedLastMonth: true },
		])
			expect((await answer(rename(1, "Rent 2"), { world: w })).kind).toBe(
				"booked",
			);
	});
});

describe("the version an edit is based on is the server's, never a placeholder", () => {
	it("a single edit is based on the version the row holds", async () => {
		const { got } = await book(rename(1, "Rent 2"), {
			rows: world({}, withVersion("rent", 7)),
		});
		expect(got.booked.envelopeBase).toEqual({ version: 7 });
		// The booking's own row moved to the placeholder 8.
		const change = got.booked.changes.find((c) => c.table === "envelopes");
		expect(change).toMatchObject({
			before: { version: 7 },
			after: { version: 8 },
		});
	});

	it("a second edit of the same envelope is based on the first entry, and its stale version is not compared", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		// 7 is what the screen read; the overlay holds the placeholder 8. Neither is compared.
		const second = await book(target(2, "rent", { expectedVersion: 7 }), {
			rows,
			entries: [first.entry],
		});
		expect(second.got.booked.envelopeBase).toEqual({ after: ID(1) });
		const change = second.got.booked.changes.find(
			(c) => c.table === "envelopes",
		);
		expect(change).toMatchObject({
			before: { version: 8 },
			after: { version: 9 },
		});
	});

	it("without anything queued, a stale version the caller read is the server's 409 reason", async () => {
		const got = await answer(target(1, "rent", { expectedVersion: 6 }), {
			rows: world({}, withVersion("rent", 7)),
		});
		expect(got).toMatchObject({
			kind: "refused",
			reason: "budget_envelope_changed",
			code: "ENVELOPE_CHANGED",
			message: "this envelope changed since you read it",
		});
		expect(BUDGET_REASON_OF.ENVELOPE_CHANGED).toBe("budget_envelope_changed");
		expect(
			(
				await answer(target(1, "rent", { expectedVersion: 7 }), {
					rows: world({}, withVersion("rent", 7)),
				})
			).kind,
		).toBe("booked");
	});

	it("an edit acked and not pulled yet is based on the version its answer named", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		const acked = { ...first.entry, ack: { version: "9", pull: 1 } };
		const second = await book(rename(2, "Rent 3"), {
			rows,
			entries: [acked],
		});
		expect(second.got.booked.envelopeBase).toEqual({ version: 9 });
	});

	it("an envelope with no number version is refused with Sync first, never booked on a guess", async () => {
		const rows = world({}, (r) => {
			r.envelopes = r.envelopes.map((e) =>
				e.id === "rent" ? ({ ...e, version: undefined } as never) : e,
			);
		});
		for (const op of [rename(1, "x"), target(2), regroup(3, "spending-group")])
			expect(await answer(op, { rows })).toMatchObject({
				kind: "refused",
				reason: "sync_first",
				code: null,
				message: "Sync first",
			});
	});

	it("an id the outbox or the acked list already holds is ID_REUSED, before a stale version", async () => {
		const first = await book(rename(1, "Rent 2"), {
			rows: world({}, withVersion("rent", 7)),
		});
		const got = await answer(rename(1, "Rent 3", "dining", 99), {
			rows: world({}, withVersion("dining", 3)),
			entries: [first.entry],
		});
		expect(got).toMatchObject({
			kind: "refused",
			reason: "budget_id_reused",
			code: "ID_REUSED",
			message: "that id was already used for another change",
		});
	});
});

describe("the refusals come in the server's order", () => {
	const archived = (id: string, version: number) => (rows: Rows) => {
		rows.envelopes = rows.envelopes.map((e) =>
			e.id === id ? { ...e, version, archivedAt: NOW } : e,
		);
	};
	const refusal = async (
		op: EnvelopeOp,
		o: Parameters<typeof answer>[1] = {},
	) => {
		const got = await answer(op, o);
		if (got.kind !== "refused") throw new Error(JSON.stringify(got));
		return got;
	};

	it("a stale version answers before the archived check, and the version it has now lets the check answer", async () => {
		const rows = world({}, archived("rent", 7));
		for (const op of [
			target(1, "rent", { expectedVersion: 6 }),
			rename(2, "x", "rent", 6),
		])
			expect(await refusal(op, { rows })).toMatchObject({
				code: "ENVELOPE_CHANGED",
				reason: "budget_envelope_changed",
			});
		for (const op of [
			target(3, "rent", { expectedVersion: 7 }),
			rename(4, "x", "rent", 7),
		])
			expect(await refusal(op, { rows })).toMatchObject({
				code: "INVALID",
				message: "that envelope is archived",
			});
	});

	it("a used id answers before a stale version, and after the state checks when no version was named", async () => {
		const first = await book(rename(1, "x", "dining"));
		const rows = world({}, withVersion("rent", 7));
		expect(
			await refusal(rename(1, "y", "rent", 3), {
				rows,
				entries: [first.entry],
			}),
		).toMatchObject({ code: "ID_REUSED" });
		// No version named: the archived check comes first.
		const gone = world({}, archived("rent", 7));
		expect(
			await refusal(rename(1, "y", "rent"), {
				rows: gone,
				entries: [first.entry],
			}),
		).toMatchObject({ code: "INVALID", message: "that envelope is archived" });
		// And with nothing else wrong the id is what refuses.
		expect(
			await refusal(rename(1, "y", "rent"), { rows, entries: [first.entry] }),
		).toMatchObject({ code: "ID_REUSED" });
	});

	it("a target is refused by Everything else, then the Wealth link, then its shape, before a template is looked for", async () => {
		const ghost = { templateId: "tpl-gone" };
		// Everything else is "spending": a bill target is refused before the unknown template is the server's.
		expect(await refusal(bill(1, ghost, "spending"))).toMatchObject({
			code: "INVALID",
			message: "Everything else is a Monthly or No target envelope",
		});
		const linked = world({}, (r) => {
			r.envelopes = r.envelopes.map((e) =>
				e.id === "dining" ? { ...e, wealthAccountId: "acc" } : e,
			);
		});
		expect(await refusal(target(2, "dining"), { rows: linked })).toMatchObject({
			code: "INVALID",
			message: "an envelope linked to a Wealth account stays a savings goal",
		});
		// Both rules refuse (a MONTHLY target on a BILL kind, on Everything else): the envelope's own rule speaks first.
		const both: EnvelopeOp = {
			kind: "setTarget",
			body: {
				id: ID(4),
				envelopeId: "spending",
				kind: "BILL",
				target: {
					kind: "MONTHLY",
					amount: "1.00",
					mode: "REFILL",
					cadence: "MONTH",
				},
			},
		};
		expect(await refusal(both)).toMatchObject({
			message: "Everything else is a Monthly or No target envelope",
		});
		expect(
			await refusal({
				...both,
				body: { ...both.body, envelopeId: "dining" },
			} as EnvelopeOp),
		).toMatchObject({ message: "a MONTHLY target needs a MONTHLY envelope" });
		// A MONTHLY kind with a bill target: the shape is refused before the unknown template.
		const mismatch: EnvelopeOp = {
			kind: "setTarget",
			body: {
				id: ID(3),
				envelopeId: "rent",
				kind: "MONTHLY",
				target: { kind: "BILL_TEMPLATE", templateId: "tpl-gone" },
			},
		};
		expect(await refusal(mismatch)).toMatchObject({
			code: "INVALID",
			message: "a BILL_TEMPLATE target needs a BILL envelope",
		});
	});

	it("a missing envelope and a missing group, then the id", async () => {
		expect(await refusal(rename(1, "x", "ghost"))).toMatchObject({
			code: "NOT_FOUND",
			message: "no such envelope",
			reason: "budget_not_found",
		});
		const first = await book(rename(1, "x", "dining"));
		expect(
			await refusal(regroup(1, "group-gone"), { entries: [first.entry] }),
		).toMatchObject({ code: "NOT_FOUND", message: "no such group" });
	});

	it("the route's body check comes first: a bad body is refused as invalid_body, and a digit past the currency's decimals is too", async () => {
		const bad: EnvelopeOp = {
			kind: "setTarget",
			body: {
				id: "not-a-uuid",
				envelopeId: "rent",
				kind: "NONE",
				target: null,
			},
		};
		expect(await refusal(bad)).toMatchObject({
			reason: "invalid_body",
			code: null,
		});
		expect(
			await refusal(target(1, "rent", { amount: "10.001" })),
		).toMatchObject({
			reason: "invalid_body",
			message: "amount 10.001 has more decimals than ARS allows (2)",
		});
	});
});

describe("the queue: an edit waits for its own lane and what its target follows", () => {
	it("a parked edit of the same envelope blocks the next one; an unsent one with the gate shut makes it busy", async () => {
		const first = await book(rename(1, "Rent 2"));
		expect(
			await answer(rename(2, "Rent 3"), {
				entries: [{ ...first.entry, parked: true }],
			}),
		).toEqual({ kind: "blocked" });
		expect(
			await answer(rename(2, "Rent 3"), {
				entries: [first.entry],
				feature: false,
			}),
		).toEqual({ kind: "busy" });
		// Another envelope's lane is not this one's.
		expect(
			(
				await answer(rename(2, "Dining 2", "dining"), {
					entries: [first.entry],
				})
			).kind,
		).toBe("booked");
	});

	it("an edit the server must take (categories) is busy behind its own lane, online with nothing ahead", async () => {
		const op: EnvelopeOp = {
			kind: "updateEnvelope",
			body: { id: ID(5), envelopeId: "rent", categoryIds: [] },
		};
		expect(await answer(op)).toEqual({ kind: "online", why: "categories" });
		const first = await book(rename(1, "Rent 2"));
		expect(await answer(op, { entries: [first.entry] })).toEqual({
			kind: "busy",
		});
	});

	it("a bill that follows a recurring expense the device holds is booked", async () => {
		const rows = world({}, (r) => {
			r.recurringTemplates = [
				{
					id: "tpl",
					name: "Rent",
					amount: "3000",
					currency: "ARS",
					frequency: "MONTHLY",
					nextDueDate: new Date("2026-12-20T15:00:00Z"),
					anchorDay: 20,
					direction: "OUT",
					isActive: true,
					autoPay: false,
					amountMode: "FIXED",
					category: null,
					version: null,
				},
			];
		});
		const got = await answer(bill(1, { templateId: "tpl" }), { rows });
		expect(got.kind).toBe("booked");
		expect(got.kind === "booked" && got.booked.chainOn).toBeUndefined();
	});

	it("a template the device does not hold is the server's: online when nothing names it, never a refusal", async () => {
		expect(await answer(bill(1, { templateId: "tpl-gone" }))).toEqual({
			kind: "online",
			why: "reference_unknown",
		});
		expect(await answer(bill(1, { liabilityId: "acc-gone" }))).toEqual({
			kind: "online",
			why: "reference_unknown",
		});
	});

	it("a recurring expense an unsent entry created is found in the overlay, and the edit chains on that entry; a parked one blocks it", async () => {
		const template = {
			id: "tpl",
			name: "",
			amount: "3000",
			currency: "ARS",
			frequency: "MONTHLY",
			nextDueDate: new Date("2026-12-20T15:00:00Z"),
			anchorDay: 20,
			direction: "OUT",
			isActive: true,
			autoPay: false,
			amountMode: "FIXED",
			category: null,
			version: null,
		};
		const { name: _name, category: _category, ...bare } = template;
		const create = entry("t-create", {
			entity: "recurring",
			targetId: "tpl",
			changes: [
				{
					table: "recurringTemplates",
					id: "tpl",
					before: null,
					after: bare as never,
				},
			],
		});
		const got = await answer(bill(1, { templateId: "tpl" }), {
			entries: [create],
		});
		expect(got.kind).toBe("booked");
		expect(got.kind === "booked" && got.booked.chainOn).toEqual(["t-create"]);
		expect(
			await answer(bill(1, { templateId: "tpl" }), {
				entries: [{ ...create, parked: true }],
			}),
		).toEqual({ kind: "blocked" });
		// followedBy names exactly the entries that wrote it.
		expect(
			followedBy([create, entry("other")], bill(1, { templateId: "tpl" })).map(
				(e) => e.clientId,
			),
		).toEqual(["t-create"]);
	});

	it("a debt an unsent entry created is found too, and a debt that is not a liability is the domain's refusal", async () => {
		const account = (type: string) =>
			({
				id: "acc",
				type,
				currency: "ARS",
				balance: "100",
				exchangeRate: null,
				exchangeRateType: null,
				closedAt: null,
				createdAt: NOW,
				inBudget: null,
				countedUnits: "0",
				isLiquid: false,
				iconKind: null,
				version: 0,
				minimumPayment: "10",
				dueDate: 20,
				interestRate: null,
			}) as never;
		const create = (type: string) =>
			entry("a-create", {
				entity: "accounts",
				targetId: "acc",
				changes: [
					{
						table: "accounts",
						id: "acc",
						before: null,
						after: account(type),
					},
				],
			});
		const got = await answer(bill(1, { liabilityId: "acc" }), {
			entries: [create("LIABILITY_CREDIT_CARD")],
		});
		expect(got.kind).toBe("booked");
		expect(got.kind === "booked" && got.booked.chainOn).toEqual(["a-create"]);
		expect(
			await answer(bill(1, { liabilityId: "acc" }), {
				entries: [create("CASH")],
			}),
		).toMatchObject({
			kind: "refused",
			reason: "budget_invalid",
			message: "a bill follows one of your debts",
		});
	});
});

describe("queue order: a rename or a regroup never holds a movement, a target does", () => {
	it("keeps the rename's entity in LEAVES_BUDGET_ALONE and the target's out", () => {
		expect(LEAVES_BUDGET_ALONE.has(ENVELOPE_UPDATE_ENTITY)).toBe(true);
		expect(LEAVES_BUDGET_ALONE.has(ENVELOPE_TARGET_ENTITY)).toBe(false);
		expect(envelopeEntityOf(rename(1, "x"))).toBe(ENVELOPE_UPDATE_ENTITY);
		expect(envelopeEntityOf(regroup(1, "spending-group"))).toBe(
			ENVELOPE_UPDATE_ENTITY,
		);
		expect(envelopeEntityOf(target(1))).toBe(ENVELOPE_TARGET_ENTITY);
	});

	it("aheadOf lists a queued target, parked or not, and leaves out a rename, a regroup and an acked entry", async () => {
		const renamed = await book(rename(1, "x"));
		const regrouped = await book(regroup(2, "spending-group", "dining"));
		const targeted = await book(target(3, "spending"));
		const acked = {
			...(await book(target(4, "dining"))).entry,
			ack: { version: "3", pull: 1 },
		};
		expect(
			aheadOf([
				renamed.entry,
				regrouped.entry,
				targeted.entry,
				{ ...targeted.entry, clientId: "p", parked: true },
				acked,
			]).map((e) => e.clientId),
		).toEqual([ID(3), "p"]);
	});

	it("a movement books past a queued rename and waits behind a queued target", async () => {
		const { answerMovement } = await import("./movement-book");
		const move = {
			kind: "assign" as const,
			body: {
				batchId: ID(500),
				month: THIS,
				mode: "add" as const,
				items: [{ id: ID(501), envelopeId: "dining", amount: "100.00" }],
			},
		};
		const deps = (entries: PendingEntry[]) => ({
			store: new MemoryStore({ rows: world() }),
			entries,
			settledPull: 1,
			engineReady: true,
			feature: true,
			...WHO,
		});
		// A gate shut by the Limits style so the answer says whether the movement waits.
		const shut = (entries: PendingEntry[]) => ({
			...deps(entries),
			store: new MemoryStore({ rows: world({ style: "LIMITS" }) }),
		});
		const renamed = await book(rename(1, "x"));
		const targeted = await book(target(2, "spending"));
		expect(await answerMovement(shut([renamed.entry]), move)).toMatchObject({
			kind: "online",
		});
		expect(await answerMovement(shut([targeted.entry]), move)).toEqual({
			kind: "busy",
		});
		// And a parked target blocks it.
		expect(
			await answerMovement(shut([{ ...targeted.entry, parked: true }]), move),
		).toEqual({ kind: "blocked" });
	});
});

describe("discard: undo of an unsent edit", () => {
	const discard = (
		entries: PendingEntry[],
		clientId: string,
		rows: Rows = world(),
	) =>
		discardEnvelopeEdit(new MemoryStore({ rows }), entries, 1, clientId, WHO);

	it("a lone edit, an unknown one and a sent one", async () => {
		const first = await book(rename(1, "x"));
		expect(await discard([first.entry], ID(1))).toEqual({ kind: "ok" });
		expect(await discard([first.entry], "nope")).toEqual({ kind: "unknown" });
		expect(
			await discard(
				[{ ...first.entry, ack: { version: "1", pull: 1 } }],
				ID(1),
			),
		).toEqual({ kind: "sent" });
	});

	it("is refused while a later edit of the same envelope chains on it; another envelope's does not", async () => {
		const first = await book(rename(1, "x"));
		const second = await book(target(2, "rent"), { entries: [first.entry] });
		const other = await book(rename(3, "y", "dining"), {
			entries: [first.entry, second.entry],
		});
		expect(await discard([first.entry, second.entry], ID(1))).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
		expect(
			await discard([first.entry, second.entry, other.entry], ID(3)),
		).toEqual({ kind: "ok" });
		// The last of the lane may go.
		expect(await discard([first.entry, second.entry], ID(2))).toEqual({
			kind: "ok",
		});
	});

	it("a target is refused while a later queued movement would be refused without it; a rename never is", async () => {
		// A queued assign of 1_000 minor to Dining and a target on Dining: the assign does not depend on the target.
		const targeted = await book(target(1, "dining"));
		const assign = entry(ID(10), {
			entity: "budget",
			targetId: "budget:book",
			changes: [
				{
					table: "budgetMovements",
					id: ID(10),
					before: null,
					after: movementRow(ID(10), { toEnvelopeId: "dining" }),
				},
			],
		});
		expect(await discard([targeted.entry, assign], ID(1))).toEqual({
			kind: "ok",
		});
		const renamed = await book(rename(2, "x", "dining"));
		expect(await discard([renamed.entry, assign], ID(2))).toEqual({
			kind: "ok",
		});
	});

	it("fails closed when the engine cannot run the check: a later queued movement is named", async () => {
		const targeted = await book(target(1, "dining"));
		const assign = entry(ID(10), {
			entity: "budget",
			targetId: "budget:book",
			changes: [
				{
					table: "budgetMovements",
					id: ID(10),
					before: null,
					after: movementRow(ID(10), { toEnvelopeId: "dining" }),
				},
			],
		});
		const got = await discardEnvelopeEdit(
			new MemoryStore({ rows: world() }),
			[targeted.entry, assign],
			1,
			ID(1),
			WHO,
			false,
		);
		expect(got).toEqual({ kind: "dependent", entries: [ID(10)] });
	});
});

describe("the engine's typed answer", () => {
	const noPersistence = {
		commit: () => undefined,
		beginPull: () => undefined,
		finishPull: () => undefined,
		abandonPull: () => undefined,
		close: () => undefined,
	};
	const pendingOf = (entries: PendingEntry[]): PendingSource => ({
		entries: () => entries,
		retire: () => undefined,
		takeLeft: () => [],
	});
	const engineOver = (o: { complete: boolean; entries?: PendingEntry[] }) =>
		createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
			storage: async () => ({
				loaded: { rows: world(), cursors: {}, complete: o.complete },
				persistence: noPersistence,
				dispose: async () => undefined,
			}),
			pending: pendingOf(o.entries ?? []),
			warn: vi.fn(),
		});

	it("is online while the engine holds no whole pull, busy behind a queued edit of the envelope, and the flag is part of the answer", async () => {
		const upgrading = engineOver({ complete: false });
		expect(upgrading.status).not.toBe("ready");
		expect(
			await upgrading.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: true }),
		).toEqual({ kind: "online", why: "engine_not_ready" });
		const first = await book(rename(2, "y"));
		const waiting = engineOver({ complete: false, entries: [first.entry] });
		expect(
			await waiting.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: true }),
		).toEqual({ kind: "busy" });
		const parked = engineOver({
			complete: false,
			entries: [{ ...first.entry, parked: true }],
		});
		expect(
			await parked.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: true }),
		).toEqual({ kind: "blocked" });
		const whole = engineOver({ complete: true });
		expect(
			(await whole.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: true }))
				.kind,
		).toBe("booked");
		expect(
			await whole.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: false }),
		).toEqual({ kind: "online", why: "feature_off" });
	});

	it("books over the pending writes and stores nothing: the same booking twice is the same answer", async () => {
		const engine = engineOver({ complete: true });
		const a = await engine.bookEnvelopeEdit(target(1), { envelopeEdits: true });
		const b = await engine.bookEnvelopeEdit(target(1), { envelopeEdits: true });
		expect(a.kind).toBe("booked");
		expect(b).toEqual(a);
	});

	it("answers the discard of an unsent edit from the phone's list", async () => {
		const first = await book(rename(1, "x"));
		const second = await book(target(2, "rent"), { entries: [first.entry] });
		const engine = engineOver({
			complete: true,
			entries: [first.entry, second.entry],
		});
		expect(await engine.discardEnvelopeEdit(ID(1))).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
		expect(await engine.discardEnvelopeEdit(ID(2))).toEqual({ kind: "ok" });
		expect(await engine.discardEnvelopeEdit("nope")).toEqual({
			kind: "unknown",
		});
	});
});

describe("a re-based edit is booked without the entries it replaces, and Try again reads the pulled version", () => {
	const noPersistence = {
		commit: () => undefined,
		beginPull: () => undefined,
		finishPull: () => undefined,
		abandonPull: () => undefined,
		close: () => undefined,
	};
	const engineOver = (rows: Rows, entries: PendingEntry[]) =>
		createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
			storage: async () => ({
				loaded: { rows, cursors: {}, complete: true },
				persistence: noPersistence,
				dispose: async () => undefined,
			}),
			pending: {
				entries: () => entries,
				retire: () => undefined,
				takeLeft: () => [],
			},
			warn: vi.fn(),
		});

	it("a parked edit of the lane blocks a new one, and is left out of the booking when it is the one being replaced: the base is the stored version", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(2, "y"), {
			rows: world({}, withVersion("rent", 7)),
		});
		const later = await book(regroup(3, "spending-group"), {
			rows: world({}, withVersion("rent", 7)),
			entries: [first.entry],
		});
		const entries = [
			{ ...first.entry, parked: true },
			{ ...later.entry, parked: true },
		];
		const engine = engineOver(rows, entries);
		expect(
			await engine.bookEnvelopeEdit(rename(1, "x"), { envelopeEdits: true }),
		).toEqual({ kind: "blocked" });
		// Replacing only the first leaves the second in the lane: still held.
		expect(
			await engine.bookEnvelopeEdit(rename(1, "x"), {
				envelopeEdits: true,
				replacing: [ID(2)],
			}),
		).toEqual({ kind: "blocked" });
		const rebased = await engine.bookEnvelopeEdit(rename(1, "x"), {
			envelopeEdits: true,
			replacing: [ID(2), ID(3)],
		});
		expect(rebased.kind).toBe("booked");
		if (rebased.kind !== "booked") return;
		// Neither entry is in the overlay, so the row is at the version the pull left, and the base says so.
		expect(rebased.booked.envelopeBase).toEqual({ version: 7 });
	});

	it("reads the stored version of an envelope with no pending write laid over it", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(2, "y"), {
			rows: world({}, withVersion("rent", 7)),
		});
		const engine = engineOver(rows, [first.entry]);
		expect(await engine.storedEnvelope("rent")).toEqual({ version: 7 });
		// The overlay shows the queued edit's placeholder; the stored read never does.
		expect(
			await engine.readWithPending((view) => envelopeSeenOf(view, "rent")),
		).toEqual({ version: 8 });
		expect(await engine.storedEnvelope("nope")).toBeNull();
	});

	it("the overlay read the phone's overlayEnvelope makes holds an acked edit's answered version over the pulled one", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(2, "y"), {
			rows: world({}, withVersion("rent", 7)),
		});
		const acked = { ...first.entry, ack: { version: "9", pull: 1 } };
		const engine = engineOver(rows, [acked]);
		// The store still says 7 (no pull yet); the acked answer is 9.
		expect(await engine.storedEnvelope("rent")).toEqual({ version: 7 });
		expect(
			await engine.readWithPending((view) => envelopeSeenOf(view, "rent")),
		).toEqual({ version: 9 });
	});

	it("an envelope with no whole number version is never read: nothing is sent on a guess", async () => {
		const rows = world({}, (r) => {
			r.envelopes = r.envelopes.map((e) =>
				e.id === "rent" ? ({ ...e, version: undefined } as never) : e,
			);
		});
		const engine = engineOver(rows, []);
		expect(await engine.storedEnvelope("rent")).toBeNull();
	});
});

describe("a queued envelope edit in the overlay", () => {
	const versionIn = (rows: Rows, entries: PendingEntry[]) =>
		readOverlaid(new MemoryStore({ rows }), entries, 1, (view) => {
			const rent = view.get("envelopes", "rent");
			return { version: rent?.version, name: rent?.name, group: rent?.groupId };
		});

	it("lays its version and group over the row, and keeps the store's name", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		const regrouped = await book(regroup(2, "spending-group"), {
			rows,
			entries: [first.entry],
		});
		expect(await versionIn(rows, [first.entry])).toEqual({
			version: 8,
			name: "Rent",
			group: "bills",
		});
		expect(await versionIn(rows, [first.entry, regrouped.entry])).toEqual({
			version: 9,
			name: "Rent",
			group: "spending-group",
		});
	});

	it("an entry whose row another device changed since is left out, not laid over the newer row", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		const moved = world({}, withVersion("rent", 9));
		expect((await versionIn(moved, [first.entry])).version).toBe(9);
	});

	it("an acked entry shows the version its answer named until a pull has seen it", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		const acked = { ...first.entry, ack: { version: "11", pull: 1 } };
		expect((await versionIn(rows, [acked])).version).toBe(11);
	});

	it("shows the name a queued rename gives, from the entry's memory-only names, and the store's name without them", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(rename(1, "Rent 2"), { rows });
		const named = { ...first.entry, envelopeNames: { rent: "Rent 2" } };
		expect((await versionIn(rows, [named])).name).toBe("Rent 2");
		expect((await versionIn(rows, [first.entry])).name).toBe("Rent");
		// Another envelope's name is not touched.
		const other = await readOverlaid(
			new MemoryStore({ rows }),
			[named],
			1,
			(v) => v.get("envelopes", "dining")?.name,
		);
		expect(other).toBe("Dining");
	});

	// By hand: Nov 30 u1 sets Rent's target (start month 202611, version 7 to 8), u2 then edits
	// it again (8 to 9). u1 sends on Dec 1: the server writes start month 202612 and sort order
	// 5 and names version 8; the pull brings them. u2's booked "before" still says 202611 and
	// the old order, but the server decided those, so u2 must still replay (version 9, amount 700).
	it("an entry whose booked start month or sort order the server then decided is still replayed", async () => {
		const rows = world({}, withVersion("rent", 7));
		const first = await book(target(1, "rent", { amount: "600.00" }), { rows });
		const second = await book(target(2, "rent", { amount: "700.00" }), {
			rows,
			entries: [first.entry],
		});
		const firstAfter = first.got.booked.changes.find(
			(c) => c.table === "envelopes",
		);
		if (firstAfter?.table !== "envelopes") throw new Error("no row");
		const pulled = world({}, (r) => {
			r.envelopes = r.envelopes.map((e) =>
				e.id === "rent"
					? {
							...e,
							...firstAfter.after,
							name: "Rent",
							targetStartMonth: 202612,
							sortOrder: 5,
							version: 8,
						}
					: e,
			);
		});
		// The outbox stamped u2's before with the version u1's answer named (8).
		const stamped = {
			...second.entry,
			changes: second.entry.changes.map((c) =>
				c.table === "envelopes"
					? { ...c, before: { ...c.before, version: 8 } }
					: c,
			),
		};
		const seen = await readOverlaid(
			new MemoryStore({ rows: pulled }),
			[stamped],
			1,
			(v) => {
				const rent = v.get("envelopes", "rent");
				return {
					amount: rent?.targetAmount,
					version: rent?.version,
					start: rent?.targetStartMonth,
					order: rent?.sortOrder,
				};
			},
		);
		expect(seen).toEqual({
			amount: "700",
			version: 9,
			start: 202612,
			order: 5,
		});
	});

	it("keeps no name in the rows an entry holds", async () => {
		const first = await book(rename(1, "A secret name"));
		expect(JSON.stringify(first.entry.changes)).not.toContain("secret");
		expect(JSON.stringify(first.got.booked)).not.toContain("secret");
	});
});

describe("the view of what an edit changes, for the sheet's dry run", () => {
	// Rent has no target and Left 0 (movement-test-world). A monthly target of
	// 600.00 refilled each month needs 600.00 - 0 = 60_000 minor, and the bills
	// still need that much (nothing else in the Bills group has a target).
	const money = (minor: number) => ({ minor, currency: "ARS" });
	const viewOf = async (
		op: EnvelopeOp,
		o: Parameters<typeof answer>[1] = {},
	) => {
		const got = await answer(op, o);
		if (got.kind !== "booked") throw new Error(JSON.stringify(got));
		return got.view;
	};

	it("a target shows the envelope's target and need before and after, and what the bills still need", async () => {
		const view = await viewOf(target(1));
		expect(view).toEqual({
			envelopeId: "rent",
			target: {
				before: { kind: "NONE", amount: null, mode: null, dueDate: null },
				after: {
					kind: "MONTHLY",
					amount: money(60_000),
					mode: "REFILL",
					dueDate: null,
				},
			},
			need: { before: money(0), after: money(60_000) },
			billsShort: { before: money(0), after: money(60_000) },
			incomplete: false,
		});
	});

	it("clearing the target puts the need back, and a rename moves nothing", async () => {
		const withTarget = world({}, (rows) => {
			rows.envelopes = rows.envelopes.map((e) =>
				e.id === "rent"
					? {
							...e,
							kind: "MONTHLY",
							targetAmount: "600",
							targetMonthlyAmount: "600",
							targetMode: "REFILL",
							targetCadence: "MONTH",
							targetCurrency: "ARS",
						}
					: e,
			);
		});
		const cleared = await viewOf(
			{
				kind: "setTarget",
				body: { id: ID(2), envelopeId: "rent", kind: "NONE", target: null },
			},
			{ rows: withTarget },
		);
		expect(cleared?.need).toEqual({ before: money(60_000), after: money(0) });
		expect(cleared?.target.after).toEqual({
			kind: "NONE",
			amount: null,
			mode: null,
			dueDate: null,
		});

		const renamed = await viewOf(rename(3, "Landlord"), { rows: withTarget });
		expect(renamed?.need).toEqual({
			before: money(60_000),
			after: money(60_000),
		});
		expect(renamed?.target.before).toEqual(renamed?.target.after);
		expect(renamed?.billsShort.before).toEqual(renamed?.billsShort.after);
	});

	it("is what the booking does: the view's figures are the month view of the store after the booked rows", async () => {
		const rows = world();
		const got = await book(target(4), { rows });
		const after = new MemoryStore({ rows });
		await after.transaction(async (tx) => {
			for (const c of got.got.booked.changes) {
				if (c.table === "envelopes" && c.after)
					tx.put("envelopes", c.after as never);
			}
		});
		const dto = await deviceMonthView(after, USER, () => NOW);
		const row = dto?.groups
			.flatMap((g) => g.envelopes)
			.find((e) => e.id === "rent");
		expect(row?.target?.need).toEqual(got.got.view?.need.after);
		expect(dto?.verdict.billsShort).toEqual(got.got.view?.billsShort.after);
	});

	it("is null when either month cannot be read, or the envelope is not in it", async () => {
		const dto = await deviceMonthView(
			new MemoryStore({ rows: world() }),
			USER,
			() => NOW,
		);
		expect(viewOfEdit(null, dto, "rent")).toBeNull();
		expect(viewOfEdit(dto, null, "rent")).toBeNull();
		expect(viewOfEdit(dto, dto, "nobody")).toBeNull();
		expect(viewOfEdit(dto, dto, "rent")?.need.after).toEqual(money(0));
	});
});
