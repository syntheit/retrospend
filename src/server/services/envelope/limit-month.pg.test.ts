/**
 * A limit for one month on a real Limits book (SPEC §5.6). Real Postgres,
 * frozen clock, ARS book at blue (1,545 per USD), Buenos Aires, set up on
 * Nov 1. Amounts are pesos, by hand. Groceries has a standing 1,000; Dining
 * is a No target envelope, which only tracks until it gets a limit.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { SetLimitInput } from "~/lib/schemas/envelope-book";
import { forUser } from "~/server/services/preview";
import { adminDb } from "~/test/pg-harness";
import {
	ARS_RATES,
	arsWorld,
	installRates,
	removeRates,
	spend,
} from "./__tests__/close-world";
import { getAfford } from "./afford-read.service";
import { setLimitMutation } from "./book.mutation";
import { getMonth } from "./read.service";

const NOV_1 = new Date("2026-11-01T15:00:00Z");
const NOV_10 = "2026-11-10T15:00:00Z";
const m = (pesos: number) => pesos * 100;

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOV_1);
	await installRates(ARS_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
});

async function limitsBook(targets: Record<string, number> = {}) {
	const w = await arsWorld(
		{ style: "LIMITS", targets: { Groceries: m(1_000), ...targets } },
		NOV_1,
	);
	const id = (name: string) => w.env[name] as string;
	if (!targets.Dining)
		await adminDb.envelope.update({
			where: { id: id("Dining") },
			data: { kind: "NONE" },
		});
	const db = forUser(w.userId);
	return {
		userId: w.userId,
		bookId: w.bookId,
		id,
		db,
		limit: (pesos: number, extra: Partial<SetLimitInput> = {}) =>
			db.apply(setLimitMutation, {
				id: randomUUID(),
				envelopeId: id("Dining"),
				amountMinor: m(pesos),
				scope: "THIS_MONTH",
				...extra,
			}),
		spend: (pesos: number, date = NOV_10) =>
			spend(w, {
				amount: String(pesos),
				currency: "ARS",
				date,
				categoryName: "Dining",
			}),
		async read(name = "Dining", month?: number) {
			const view = await getMonth(w.userId, month, new Date());
			const e = view?.groups
				.flatMap((g) => g.envelopes)
				.find((x) => x.id === id(name));
			return {
				hero: (view?.verdict.lead.amount.minor ?? 0) / 100,
				has: e?.hasLimit,
				assigned: (e?.assigned.minor ?? 0) / 100,
				left: (e?.left.minor ?? 0) / 100,
				over: e?.status === "OVERSPENT",
			};
		},
	};
}

describe("a limit for this month only is a limit", () => {
	it("counts, can be gone over, and is what a purchase is asked against", async () => {
		const w = await limitsBook();
		const ask = () =>
			getAfford(w.userId, {
				envelopeId: w.id("Dining"),
				amountMinor: m(300),
			});
		expect(await w.read()).toMatchObject({ hero: 1_000, has: false });
		expect(await ask()).toMatchObject({ state: "NO_LIMIT" });

		await w.limit(500);
		await w.spend(100);
		expect(await w.read()).toMatchObject({ hero: 1_400, has: true, left: 400 });
		expect(await ask()).toMatchObject({
			state: "FITS",
			after: { minor: m(100), currency: "ARS" },
		});

		await w.spend(550);
		expect(await w.read()).toMatchObject({ hero: 850, left: -150, over: true });
	});
});
