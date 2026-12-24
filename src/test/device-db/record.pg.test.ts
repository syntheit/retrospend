// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** Records what the server answers to the spike's scenario, with the rows it started from (packages/device-db). */
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import * as entry from "../../../packages/device-db/spike/entry";
import { pack } from "../../../packages/device-db/spike/pack";
import { type Entry, runnerOf } from "../../../packages/device-db/spike/runner";
import { scenario } from "../../../packages/device-db/spike/scenario";
import { createUserScopedDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import { P13_PROFILES } from "../device-ledger";
import { seedRates } from "../device-ledger";
import { LARGE_SIZE, seedParityLedger, SMALL_SIZE } from "../parity/ledger";
import { seedParityRates } from "../parity/rates";
import { adminDb } from "../pg-harness";
import schema from "../../../packages/device-db/src/model-schema.json";

vi.mock("node:crypto", async (original) => {
	const real = await original<typeof import("node:crypto")>();
	const { isSeeding, seededUUID } = await import("../../../packages/device-db/spike/seeded");
	return { ...real, randomUUID: () => (isSeeding() ? seededUUID() : real.randomUUID()) };
});

const OUT = process.env.DEVICE_DB_OUT ?? "/tmp/device-db";
const CLOCK = new Date("2026-10-15T15:00:00Z");
const lower = (s: string) => (s[0] as string).toLowerCase() + s.slice(1);

const PROFILES = {
	...P13_PROFILES,
	kwd: { home: "KWD", timeZone: "Asia/Kuwait", startDay: 28 },
};
const large = process.env.DEVICE_DB_LARGE === "1";

it("records", { timeout: 900_000 }, async () => {
	mkdirSync(OUT, { recursive: true });
	process.env.DEFAULT_TIME_ZONE = "Pacific/Auckland";
	await seedRates();
	await seedParityRates(7);
	const names = Object.keys(PROFILES) as (keyof typeof PROFILES)[];
	const picked = large ? names.slice(0, 1) : [names[0], "kwd" as const];
	const index: unknown[] = [];
	for (const name of picked as string[]) {
		const profile = (PROFILES as Record<string, any>)[name];
		const ledger = await seedParityLedger({ seed: 7, size: large ? LARGE_SIZE : SMALL_SIZE, profile, clocks: [CLOCK] });
		const userId = ledger.userId;
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(CLOCK);
		const rows: Record<string, unknown[]> = {};
		const skipped: string[] = [];
		for (const model of Object.keys(schema)) {
			if (model === "User" || model === "ExchangeRate") {
				rows[model] = model === "User"
					? await adminDb.user.findMany({ where: { id: { in: [userId, ledger.bobId] } } })
					: await adminDb.exchangeRate.findMany();
				continue;
			}
			try {
				rows[model] = await userTransaction(adminDb, userId, (tx) => (tx as any)[lower(model)].findMany());
			} catch {
				skipped.push(model);
			}
		}
		const db = createUserScopedDb(userId);
		const context = {
			headers: new Headers(),
			user: { db, timeZone: profile.timeZone, principal: { kind: "mobile", userId, role: "USER", scopes: [], sessionScopes: [], tokenId: "t", expiresAt: null, clientId: null, protected: false } },
		};
		const log: Entry[] = [];
		await scenario(runnerOf(entry.routers, context, log), profile.home, () => adminDb.budgetBook.deleteMany({ where: { createdById: userId } }));
		vi.useRealTimers();
		const file = `${OUT}/${large ? "large" : name.replace(/\W+/g, "-").slice(0, 24)}.json`;
		writeFileSync(file, JSON.stringify({ name, profile, userId, rows: pack(rows), log }));
		index.push({ file, skipped, rows: Object.fromEntries(Object.entries(rows).filter(([, r]) => r.length).map(([k, r]) => [k, r.length])), calls: log.length, errors: log.filter((e) => e.error).map((e) => [e.route, e.error]) });
	}
	writeFileSync(`${OUT}/index.json`, JSON.stringify(index, null, 1));
	expect(index.length).toBeGreaterThan(0);
});
