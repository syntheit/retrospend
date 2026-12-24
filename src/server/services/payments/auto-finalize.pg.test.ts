/**
 * Auto-finalize on real Postgres, through userTransaction and RLS as the
 * payee. Fixture (ARS home, Blue rates ARS 1,355 and BRL 5 per USD, so
 * BRL 1 = ARS 271): the payer owes ARS 10,000 outside projects and BRL 100
 * in a trip, which is ARS 10,000 + 27,100 = ARS 37,100.
 *
 * Every payment is recorded through payment.record, then its rows are aged
 * against a fixed past `NOW`, so a payment another test file left in the
 * same database is never stale for these sweeps.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
	arsUser,
	ref,
	seedProject,
	seedRates,
	seedShare,
	type TestUser,
} from "~/server/api/v1/__tests__/g3-fixtures";
import { readEventFeed, WHOLE_FEED } from "~/server/services/events/feed";
import { forUser } from "~/server/services/preview";
import {
	addDevice,
	allSendersConfig,
	recordingSenders,
	sweepUntilPushed,
} from "~/server/services/push/pg-fixtures";
import { planPush } from "~/server/services/push/recipients";
import { runPushWorker } from "~/server/services/push/worker";
import { computeBalance } from "~/server/services/shared-expenses/balance";
import { fanOutEvents } from "~/server/services/webhooks/worker";
import {
	adminDb,
	fixtureDb,
	fixtureNameIndex,
	openTransactionsEnded,
} from "~/test/pg-harness";
import {
	finalizeStaleProposedPayments,
	sweepStalePayments,
} from "./auto-finalize";
import { confirmPayment, unconfirmPayment } from "./confirm.mutation";
import { applyPayment } from "./procedures";
import { removeRecordedPayment } from "./reverse.mutation";

const NOW = new Date("2020-01-15T12:00:00.000Z");
const DAY = 86_400_000;
const NONE = {
	finalized: 0,
	overClaimed: 0,
	raced: 0,
	reopened: 0,
	failed: 0,
};

interface Pair {
	payer: TestUser;
	payee: TestUser;
	shares: string[];
}

/** The payer owes the payee ARS 10,000 and, with `withTrip`, BRL 100 in a trip. */
async function pair(withTrip = true): Promise<Pair> {
	const [payer, payee] = [await arsUser(), await arsUser()];
	const a = await seedShare(ref(payee), ref(payer), "10000", "ARS");
	if (!withTrip) return { payer, payee, shares: [a.id] };
	const trip = await seedProject(payee, [{ user: payer, role: "EDITOR" }]);
	const b = await seedShare(ref(payee), ref(payer), "100", "BRL", {
		projectId: trip,
		date: "2026-10-09",
	});
	return { payer, payee, shares: [a.id, b.id] };
}

/** The payer's payment of `amount` ARS, aged `ageMs` at NOW; returns its id. */
async function pay(p: Pair, amount: string, ageMs = 8 * DAY) {
	const { value } = await applyPayment(p.payer.db, p.payer.user.id, {
		person: ref(p.payee),
		direction: "outgoing",
		currency: "ARS",
		amount,
	});
	if (!value.recorded) throw new Error("not recorded");
	await age(value.paymentId, ageMs);
	return value.paymentId;
}

const age = (paymentId: string, ageMs: number) =>
	adminDb.settlement.updateMany({
		where: { paymentGroupId: paymentId },
		data: { initiatedAt: new Date(NOW.getTime() - ageMs) },
	});

const state = async (paymentId: string) => ({
	header: await adminDb.payment.findUniqueOrThrow({
		where: { id: paymentId },
	}),
	rows: await adminDb.settlement.findMany({
		where: { paymentGroupId: paymentId },
		orderBy: [{ currency: "asc" }, { id: "asc" }],
	}),
});

const settledEntries = async (paymentId: string) =>
	(
		await adminDb.auditLogEntry.findMany({
			where: { action: "SETTLED", targetType: "SETTLEMENT" },
		})
	).filter(
		(e) =>
			(e.changes as { paymentGroupId?: string } | null)?.paymentGroupId ===
			paymentId,
	);

beforeAll(seedRates);

describe("auto-finalize of a payment pending for more than 7 days", () => {
	it("finalizes it as the payee: rows, header, split locks and audit", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		const before = await state(id);
		expect(before.header.status).toBe("PROPOSED");
		expect(before.rows.map((r) => [r.currency, r.amount.toString()])).toEqual([
			["ARS", "10000"],
			["BRL", "100"],
		]);

		const result = await sweepStalePayments(NOW);
		expect(result).toEqual({ ...NONE, finalized: 1 });

		const after = await state(id);
		expect(after.header.status).toBe("FINALIZED");
		// The payer's date and method stay, as they do when the payee confirms.
		expect(after.header.paidOn).toEqual(before.header.paidOn);
		expect(after.header.amount.toString()).toBe("37100");
		expect(
			after.rows.map((r) => [
				r.currency,
				r.amount.toString(),
				r.convertedAmount?.toString() ?? null,
				r.status,
				r.confirmedByPayer,
				r.confirmedByPayee,
				r.autoConfirmedReason,
				r.settledAt !== null,
			]),
		).toEqual([
			["ARS", "10000", null, "FINALIZED", true, true, null, true],
			["BRL", "100", "27100", "FINALIZED", true, true, null, true],
		]);
		// Both shares are locked: the payment brought each scope to zero.
		const locked = await adminDb.sharedTransaction.findMany({
			where: { id: { in: p.shares } },
			select: { isLocked: true },
		});
		expect(locked).toEqual([{ isLocked: true }, { isLocked: true }]);
		// Balances are zero for both sides, in both currencies.
		expect(
			(await computeBalance(adminDb, ref(p.payee), ref(p.payer))).byCurrency,
		).toEqual({});
		expect(
			(await computeBalance(adminDb, ref(p.payer), ref(p.payee))).byCurrency,
		).toEqual({});

		// One entry, written by the payee, readable by both people.
		const entries = await settledEntries(id);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			actorType: "user",
			actorId: p.payee.user.id,
			context: { action: "settlement_auto_finalized" },
			changes: { automatic: true, paymentGroupId: id },
		});
		const [entry] = entries;
		if (!entry) throw new Error("no audit entry");
		const previous = (
			entry.changes as { previous: { amount: string; rows: unknown[] } }
		).previous;
		expect(previous.amount).toBe("37100");
		expect(previous.rows).toHaveLength(2);
		for (const who of [p.payer, p.payee]) {
			const seen = await who.db.auditLogEntry.findMany({
				where: { id: entries[0]?.id },
			});
			expect(seen).toHaveLength(1);
		}
	});

	it("appends payment.confirmed once, to the payee's feed and, by fan-out, the payer's", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		await sweepStalePayments(NOW);
		await sweepStalePayments(NOW);
		const confirmed = async (who: TestUser) =>
			(
				await readEventFeed(adminDb, who.user.id, { limit: 100 }, WHOLE_FEED)
			).items.filter(
				(e) =>
					e.type === "payment.confirmed" &&
					(e.entity?.id === id || e.data.ids.paymentId === id),
			);
		await openTransactionsEnded();
		// Each try fans out and reads two sealed feeds; on a loaded host one try
		// can outlast vitest's 1 s default, so the wait gets its own ceiling.
		await vi.waitFor(
			async () => {
				await fanOutEvents();
				expect(await confirmed(p.payer)).toHaveLength(1);
				expect(await confirmed(p.payee)).toHaveLength(1);
			},
			{ timeout: 10_000 },
		);
		// The payee's own event carries the figures the payment moved (ARS 37,100
		// stops being owed to them), as a manual confirm's does; the payer's copy
		// carries none of the payee's amounts.
		const [mine] = await confirmed(p.payee);
		expect(mine?.data.amounts).toContainEqual({
			name: "owed.owedToYou",
			minor: -3_710_000,
			currency: "ARS",
		});
		const [theirs] = await confirmed(p.payer);
		expect(theirs?.data.amounts).toEqual([]);
		// The event says the server made the change, in the payer's copy too; a
		// manual confirm's does not.
		expect(mine?.data.automatic).toBe(true);
		expect(theirs?.data.automatic).toBe(true);
		const q = await pair();
		const manual = await pay(q, "37100");
		await forUser(q.payee.user.id).apply(confirmPayment, {
			paymentId: manual,
			person: ref(q.payer),
		});
		// The feed append lands after the confirm's transaction ends, so wait for
		// it the same way as above instead of reading once.
		await openTransactionsEnded();
		const byHand = await vi.waitFor(async () => {
			const [event] = (
				await readEventFeed(
					adminDb,
					q.payee.user.id,
					{ limit: 100 },
					WHOLE_FEED,
				)
			).items.filter(
				(e) =>
					e.type === "payment.confirmed" && e.data.ids.paymentId === manual,
			);
			expect(event).toBeDefined();
			return event;
		});
		expect(byHand?.data).not.toHaveProperty("automatic");
	});

	it("plans no push for the sweep's event, and still plans one for a confirm", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		await sweepStalePayments(NOW);
		const event = {
			type: "payment.confirmed" as const,
			actorUserId: p.payee.user.id,
			entityId: id,
		};
		expect(await planPush(adminDb, { ...event, automatic: true })).toBeNull();
		const plan = await planPush(adminDb, event);
		expect(plan?.recipients).toEqual([
			{
				userId: p.payer.user.id,
				amount: { minor: 3_710_000, currency: "ARS" },
			},
		]);
	});

	it("sends the payer a push when the payee confirms, and none when the sweep does", async () => {
		const config = allSendersConfig();
		const toPayer = async (
			confirm: (p: Pair, id: string) => Promise<unknown>,
		) => {
			const p = await pair();
			const device = (await addDevice(p.payer.user.id, "APNS")).device.id;
			const id = await pay(p, "37100");
			await confirm(p, id);
			const { sent, senders } = recordingSenders();
			await sweepUntilPushed(() => runPushWorker({ config, senders }));
			return sent
				.filter((s) => s.target.id === device)
				.map((s) => s.message.data.type);
		};
		expect(
			await toPayer((p, id) =>
				forUser(p.payee.user.id).apply(confirmPayment, {
					paymentId: id,
					person: ref(p.payer),
				}),
			),
		).toEqual(["payment.confirmed"]);
		expect(await toPayer(() => sweepStalePayments(NOW))).toEqual([]);
	});

	it("does nothing the second time", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		expect((await sweepStalePayments(NOW)).finalized).toBe(1);
		const settledAt = (await state(id)).rows[0]?.settledAt;
		expect(await sweepStalePayments(NOW)).toEqual(NONE);
		expect(await settledEntries(id)).toHaveLength(1);
		expect((await state(id)).rows[0]?.settledAt).toEqual(settledAt);
	});

	it("leaves a payment younger than 7 days and one of exactly 7 days", async () => {
		const p = await pair();
		const fresh = await pay(p, "10000", 6 * DAY);
		const edge = await pay(p, "10000", 7 * DAY);
		expect(await sweepStalePayments(NOW)).toEqual(NONE);
		expect((await state(fresh)).header.status).toBe("PROPOSED");
		expect((await state(edge)).header.status).toBe("PROPOSED");

		// One millisecond past 7 days it is stale.
		await age(edge, 7 * DAY + 1);
		expect(await sweepStalePayments(NOW)).toEqual({ ...NONE, finalized: 1 });
		expect((await state(edge)).header.status).toBe("FINALIZED");
		expect((await state(fresh)).header.status).toBe("PROPOSED");
	});

	it("leaves a group with a row that is no longer pending", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		const [lead] = (await state(id)).rows;
		await adminDb.settlement.update({
			where: { id: lead?.id },
			data: { status: "REJECTED" },
		});
		expect(await sweepStalePayments(NOW)).toEqual(NONE);
		const { header, rows } = await state(id);
		expect(header.status).toBe("PROPOSED");
		expect(rows.map((r) => r.status)).toEqual(["REJECTED", "PROPOSED"]);
		expect(await settledEntries(id)).toHaveLength(0);
	});

	it("finalizes a payment once when two sweeps run at the same time", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		const [a, b] = await Promise.all([
			sweepStalePayments(NOW),
			sweepStalePayments(NOW),
		]);
		expect(a.finalized + b.finalized).toBe(1);
		expect(a.failed + b.failed).toBe(0);
		expect((await state(id)).header.status).toBe("FINALIZED");
		expect(await settledEntries(id)).toHaveLength(1);
	});

	it("finalizes once when two replicas sweep together, and logs counts only", async () => {
		const p = await pair();
		await pay(p, "37100");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			const results = await Promise.all([
				finalizeStaleProposedPayments(NOW),
				finalizeStaleProposedPayments(NOW),
			]);
			const total = results.reduce((t, r) => t + r.finalized, 0);
			expect(total).toBe(1);
			const lines = log.mock.calls
				.map((c) => String(c[0]))
				.filter((l) => l.startsWith("Auto-finalize"));
			expect(lines).toEqual([
				"Auto-finalize: 1 finalized, 0 left pending (over-claimed), 0 changed meanwhile, 0 reopened, 0 failed",
			]);
		} finally {
			log.mockRestore();
		}
	});

	it("settles a payment once when a confirm runs at the same time", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		const [confirmed, swept] = await Promise.allSettled([
			forUser(p.payee.user.id).apply(confirmPayment, {
				paymentId: id,
				person: ref(p.payer),
			}),
			sweepStalePayments(NOW),
		]);
		// Whichever takes the pair lock first wins; the other changes nothing.
		expect(swept.status).toBe("fulfilled");
		const sweptCount = swept.status === "fulfilled" ? swept.value.finalized : 0;
		expect((confirmed.status === "fulfilled" ? 1 : 0) + sweptCount).toBe(1);
		if (confirmed.status === "rejected")
			expect(confirmed.reason).toMatchObject({ code: "BAD_REQUEST" });
		expect((await state(id)).header.status).toBe("FINALIZED");
		expect(await settledEntries(id)).toHaveLength(1);
	});

	it("leaves a payment the payee reopened for the payee to decide", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		await sweepStalePayments(NOW);
		// The payee says it never came: unconfirm puts the claim back.
		await forUser(p.payee.user.id).apply(unconfirmPayment, {
			paymentId: id,
			person: ref(p.payer),
		});
		const reopened = await state(id);
		expect(reopened.header.status).toBe("PROPOSED");
		expect(reopened.rows.every((r) => r.status === "PROPOSED")).toBe(true);
		// The rows keep their old date, so it is stale again, and still waits.
		expect(await sweepStalePayments(NOW)).toEqual(NONE);
		expect((await state(id)).header.status).toBe("PROPOSED");
		expect(
			(
				await adminDb.auditLogEntry.findMany({
					where: { targetId: { in: reopened.rows.map((r) => r.id) } },
				})
			).map((e) => (e.context as { action: string }).action),
		).toContain("settlement_unconfirmed");
	});

	it("re-checks under the lock: a payment reopened after the id list was built stays pending", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		let reopenedAfterList = false;
		// The id list is built while the payment has never been confirmed; the
		// payee then confirms and reopens it before the sweep reaches it.
		const source = {
			$queryRaw: async (...args: Parameters<typeof adminDb.$queryRaw>) => {
				const rows = await adminDb.$queryRaw(...args);
				if (!reopenedAfterList) {
					reopenedAfterList = true;
					await forUser(p.payee.user.id).apply(confirmPayment, {
						paymentId: id,
						person: ref(p.payer),
					});
					await forUser(p.payee.user.id).apply(unconfirmPayment, {
						paymentId: id,
						person: ref(p.payer),
					});
				}
				return rows;
			},
		} as unknown as Parameters<typeof sweepStalePayments>[1];
		expect(await sweepStalePayments(NOW, source)).toEqual({
			...NONE,
			reopened: 1,
		});
		expect((await state(id)).header.status).toBe("PROPOSED");
	});

	it("leaves an over-claim pending and counts it", async () => {
		const p = await pair(false);
		// The payer claims ARS 4,000; the payee then records ARS 8,000 as
		// received, so only ARS 2,000 of the 10,000 is still owed.
		const id = await pay(p, "4000");
		await applyPayment(p.payee.db, p.payee.user.id, {
			person: ref(p.payer),
			direction: "incoming",
			currency: "ARS",
			amount: "8000",
		});
		// Left pending, and an hourly pass over it writes no log line.
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		try {
			expect(await finalizeStaleProposedPayments(NOW)).toEqual({
				...NONE,
				overClaimed: 1,
			});
			expect(
				log.mock.calls.filter((c) => String(c[0]).startsWith("Auto-finalize")),
			).toEqual([]);
		} finally {
			log.mockRestore();
		}
		const { header, rows } = await state(id);
		expect(header.status).toBe("PROPOSED");
		expect(rows.map((r) => r.status)).toEqual(["PROPOSED"]);
		expect(await settledEntries(id)).toHaveLength(0);
	});

	it("is not voidable by the payer afterwards, like a payee's confirm", async () => {
		const p = await pair();
		const id = await pay(p, "37100");
		await sweepStalePayments(NOW);
		await expect(
			forUser(p.payer.user.id).apply(removeRecordedPayment, {
				paymentId: id,
				person: ref(p.payee),
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await state(id)).header.status).toBe("FINALIZED");
	});

	it("P22: leaves a payment to a protected payee pending, and still finalizes one from a protected payer", async () => {
		const toProtected = await pair(false);
		const fromProtected = await pair(false);
		const on = (id: string) =>
			adminDb.user.update({
				where: { id },
				data: { protectionState: "ON" },
			});
		await on(toProtected.payee.user.id);
		await on(fromProtected.payer.user.id);
		const kept = await pay(toProtected, "10000");
		const done = await pay(fromProtected, "10000");
		// Only the payer-protected payment finalizes; an earlier test leaves an over-claim.
		expect((await sweepStalePayments(NOW)).finalized).toBe(1);
		const pending = await state(kept);
		expect(pending.header.status).toBe("PROPOSED");
		expect(pending.rows.map((r) => r.status)).toEqual(["PROPOSED"]);
		expect(await settledEntries(kept)).toHaveLength(0);
		expect((await state(done)).header.status).toBe("FINALIZED");
	});

	it("P22: finalizing a protected payer's payment changes no row of the payer's but the shared ones", async () => {
		const p = await pair(false);
		const payer = p.payer.user.id;
		const category = await fixtureDb.category.create({
			data: {
				userId: payer,
				name: "Prestamos",
				color: "teal",
				nameIndex: await fixtureNameIndex(payer, "Prestamos"),
			},
		});
		await fixtureDb.expense.create({
			data: {
				userId: payer,
				title: "Cena",
				amount: "10000",
				currency: "ARS",
				exchangeRate: "1355",
				amountInUSD: "7.38",
				pricingSource: "MANUAL",
				date: NOW,
				categoryId: category.id,
			},
		});
		await fixtureDb.assetAccount.create({
			data: {
				userId: payer,
				name: "Caja",
				type: "CASH",
				currency: "ARS",
				balance: "50000",
			},
		});
		const id = await pay(p, "10000");
		await adminDb.user.update({
			where: { id: payer },
			data: { protectionState: "ON" },
		});

		// Every table of the schema, so one added later is covered: its rows that
		// name the payer in any column.
		const tables = (
			await adminDb.$queryRaw<{ name: string }[]>`
				SELECT table_name AS name FROM information_schema.tables
				WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`
		).map((t) => t.name);
		const rowsOfPayer = async () => {
			const out = new Map<string, string>();
			for (const table of tables) {
				const [row] = await adminDb.$queryRawUnsafe<{ rows: string | null }[]>(
					`SELECT string_agg(j, E'\\n' ORDER BY j) AS rows
					 FROM (SELECT to_jsonb(t)::text AS j FROM "${table}" t) r
					 WHERE strpos(j, $1) > 0`,
					payer,
				);
				if (row?.rows) out.set(table, row.rows);
			}
			return out;
		};
		const before = await rowsOfPayer();
		for (const table of ["expense", "category", "asset_account"])
			expect([...before.keys()]).toContain(table);

		expect((await sweepStalePayments(NOW)).finalized).toBe(1);

		expect((await state(id)).header.status).toBe("FINALIZED");
		const after = await rowsOfPayer();
		const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
			(table) => before.get(table) !== after.get(table),
		);
		// The payment, its rows, its audit entry, and the triggers' own copies of
		// those rows (payment_tx_note): all shared with the payee.
		expect(changed.sort()).toEqual([
			"audit_log_entry",
			"payment",
			"payment_tx_note",
			"settlement",
		]);
	});
});
