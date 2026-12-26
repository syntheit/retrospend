/**
 * Rows only their id tells apart. The server reads them from Postgres and the
 * phone from its own memory, each in an order of its own, and a turn-on
 * compares the answers: a query that leaves an order open keeps protection off
 * for good. The plain suite runs a server whose text is not sealed yet and the
 * sealed suite one whose text is; the phone takes the second one's paths.
 */

import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { type DeviceDb, HELD_TABLES } from "../../../packages/device-db/src";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { adminDb, fixtureDb } from "../pg-harness";
import { hostFor } from "./phone-kit";
import { device, switchSuite, world } from "./protection-switch-support";

switchSuite();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

const AT = new Date("2026-10-05T15:00:00.000Z");
/** Later than every other row, so the one the duplicate check is asked about. */
const NEWEST = new Date("2098-01-02T15:00:00.000Z");

/** Another row like this one but for its id; a null column is left to its default. */
const twin = <T extends { id: string }>(row: T): T => ({
	...(Object.fromEntries(
		Object.entries(row).filter(([, value]) => value !== null),
	) as T),
	id: randomUUID(),
});

async function makeEqual(userId: string): Promise<void> {
	const own = { where: { userId } };
	const book = { where: { book: { createdById: userId } } };
	const bus = {
		userId,
		title: "Bus",
		amount: 700,
		currency: "ARS",
		date: NEWEST,
		createdAt: NEWEST,
		amountInUSD: 0.5,
		exchangeRate: 1400,
		pricingSource: "MANUAL",
	};
	// The table holds the lower id first.
	for (const first of ["1", "9"])
		await fixtureDb.expense.create({
			data: { ...bus, id: first + randomUUID().slice(1) },
		});

	const some = { ...own, take: 10 };
	for (const row of await fixtureDb.recurringTemplate.findMany(some))
		await fixtureDb.recurringTemplate.create({ data: twin(row) });
	for (const row of await fixtureDb.assetAccount.findMany(some))
		await fixtureDb.assetAccount.create({ data: twin(row) });
	for (const row of await fixtureDb.envelopeGroup.findMany(book))
		await fixtureDb.envelopeGroup.create({ data: twin(row) });
	for (const row of await fixtureDb.incomeRule.findMany(book))
		await fixtureDb.incomeRule.create({ data: twin(row) });

	const createdAt = AT;
	await adminDb.expense.updateMany({
		where: { userId, date: { not: NEWEST } },
		data: { createdAt },
	});
	await adminDb.expense.updateMany({
		where: { userId, date: { gte: new Date("2026-09-01"), lt: NEWEST } },
		data: { date: AT },
	});
	await adminDb.recurringTemplate.updateMany({
		...own,
		data: { createdAt, nextDueDate: AT },
	});
	await adminDb.assetAccount.updateMany({ ...own, data: { createdAt } });
	await adminDb.accountLeg.updateMany({ ...own, data: { createdAt } });
	await adminDb.transfer.updateMany({ ...own, data: { createdAt } });
	const placed = { createdAt, sortOrder: 0 };
	await adminDb.envelope.updateMany({ ...book, data: placed });
	await adminDb.envelopeGroup.updateMany({ ...book, data: placed });
	await adminDb.incomeRule.updateMany({ ...book, data: placed });
	await adminDb.budgetMovement.updateMany({ ...book, data: { createdAt } });
	await adminDb.sharedTransaction.updateMany({
		where: { splitParticipants: { some: { participantId: userId } } },
		data: { createdAt, date: AT },
	});
}

it("an account full of equal rows turns on, and no answer goes by the order the rows came in", async () => {
	const w = await world({ before: makeEqual });
	// Some currency has two rates of one day.
	const rates = await adminDb.exchangeRate.groupBy({
		by: ["currency", "date"],
		_count: true,
	});
	expect(rates.some((r) => r._count > 1)).toBe(true);

	const { handlers, createDeviceDb } = device;
	const other = async (
		db: DeviceDb,
		call: Parameters<(typeof handlers)["run"]>[1],
	) => {
		const turned = createDeviceDb();
		turned.load(HELD_TABLES.flatMap((table) => db.all(table)).reverse());
		return handlers.run(turned, call);
	};
	const asked = new Set<string>();
	const unsteady = new Set<string>();
	const bundle: typeof Bundle = {
		...device,
		handlers: {
			...handlers,
			async run(db, call) {
				const route = call.route.join(".");
				asked.add(route);
				const again = await other(db as DeviceDb, call);
				const outcome = await handlers.run(db, call);
				if (JSON.stringify(again) !== JSON.stringify(outcome))
					unsteady.add(route);
				return outcome;
			},
		},
	};
	const host = await hostFor({ ...w.input, bundle });
	expect(await w.on({ host })).toEqual({ ok: true });
	expect(asked.size).toBeGreaterThan(50);
	expect([...unsteady]).toEqual([]);
}, 240_000);

it("the server names the same one of two equal expenses as the phone", async () => {
	const w = await world({ bare: true, before: makeEqual });
	const { api } = w.input;
	const answer = await api.expenses.duplicates({
		title: "Bus",
		amount: "700",
		currency: "ARS",
		date: "2098-01-02",
	});
	expect(answer).toEqual({
		duplicate: true,
		expenseId: expect.stringMatching(/^9/),
	});
	expect(await w.on()).toEqual({ ok: true });
}, 240_000);
