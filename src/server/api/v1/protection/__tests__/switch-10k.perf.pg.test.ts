/**
 * Turning protection on and off for a large ledger on a server that has other
 * people's rows and fresh table statistics, as production does (autovacuum runs
 * ANALYZE; without it the planner guesses, and a plan that takes minutes stays
 * hidden). It asserts that both commits go through inside a limit, and logs how
 * long they take and how long somebody else waits: a member who adds and edits
 * a shared cost with this person on it, through the real routes, while the
 * commit runs. SWITCH_EXPENSES sets the size; 10,000 when it is not set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { P13_PROFILES } from "~/test/device-ledger";
import {
	LARGE_SIZE,
	type ParityLedger,
	SMALL_SIZE,
	seedParityLedger,
} from "~/test/parity/ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { seedRest } from "~/test/parity/seed-rest";
import { adminDb, sealedSuite } from "~/test/pg-harness";
import { asMobile, call } from "../../core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	stage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";

vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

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

const EXPENSES = Number(process.env.SWITCH_EXPENSES ?? 10_000);
/** Movements in the budgets of other people on the server. */
const OTHER_MOVEMENTS = 20_000;

describe.skipIf(sealedSuite)(`the switch at ${EXPENSES} expenses`, () => {
	let rates: RateSeed;
	let ledger: ParityLedger;
	let phone: Phone;
	let bob: Record<string, string>;
	let bobs: string;

	const costs = {
		amount: "900",
		currency: "ARS",
		date: "2026-10-10",
		splitMode: "EQUAL",
	};
	const user = (id: string) => ({ type: "user", id });
	/** The other member adds a shared cost with this person on it. */
	const add = () =>
		call("/shared-expenses", {
			method: "POST",
			headers: bob,
			idempotent: true,
			body: {
				...costs,
				description: "New",
				paidBy: user(ledger.bobId),
				splitWith: [user(ledger.bobId), user(ledger.userId)],
			},
		});
	/** And edits one the person filed under a category of their own. */
	const edit = () =>
		call(`/shared-expenses/${bobs}`, {
			method: "PUT",
			headers: bob,
			idempotent: true,
			body: {
				...costs,
				id: bobs,
				description: `Edited ${Date.now()}`,
				paidBy: user(ledger.bobId),
			},
		});

	beforeAll(async () => {
		rates = await seedParityRates(1);
		const profile = P13_PROFILES["ARS home, alias zone, official default"];
		const clocks = [new Date("2026-10-15T15:00:00Z")];
		const seeded = (seed: number, size: typeof LARGE_SIZE) =>
			seedParityLedger({ seed, size, profile: profile as never, clocks });
		ledger = await seeded(20261224, { ...LARGE_SIZE, expenses: EXPENSES });
		await seedRest(ledger);
		const { userId, bobId, envelopeIds, categoryIds } = ledger;
		// Rows that point at what a turn-on deletes: a third of the expenses name
		// their envelope.
		// In parts: the sync log's trigger compares the rows of one update pairwise.
		for (let left = Math.floor(EXPENSES / 3); left > 0; left -= 500)
			await adminDb.$executeRaw`
				UPDATE "expense" SET "budgetEnvelopeId" = ${envelopeIds[1]}
				WHERE "id" IN (
					SELECT "id" FROM "expense"
					WHERE "userId" = ${userId} AND "budgetEnvelopeId" IS NULL LIMIT 500)`;
		const other = await seeded(7, SMALL_SIZE);
		await adminDb.$executeRaw`
			INSERT INTO "budget_movement" ("id", "bookId", "month", "toEnvelopeId", "amount", "kind", "actorUserId")
			SELECT gen_random_uuid()::text, ${other.bookId}, 202609, ${other.envelopeIds[1]}, 1, 'ASSIGN', ${other.userId}
			FROM generate_series(1, ${OTHER_MOVEMENTS}::int)`;
		await addKeys(userId);
		phone = await newPhone(userId);
		bob = await asMobile(bobId);
		bobs = ((await (await add()).json()) as { id: string }).id;
		await adminDb.splitParticipant.updateMany({
			where: { transactionId: bobs, participantId: userId },
			data: { categoryId: categoryIds[0], categorySource: "USER" },
		});
		for (const write of [add, edit]) expect((await write()).ok).toBe(true);
	});
	afterAll(async () => {
		await dropParityRates(rates);
		await cleanUpKeys();
	});

	/** Runs a commit while the other member goes on writing. */
	async function timed(run: () => Promise<Response>) {
		await adminDb.$executeRaw`ANALYZE`;
		let done = false;
		const longest = { add: 0, edit: 0 };
		const failed: number[] = [];
		const member = async (name: "add" | "edit", write: typeof add) => {
			while (!done) {
				const started = performance.now();
				const res = await write();
				// Their own request limit is not what is measured.
				if (!res.ok && res.status !== 429) failed.push(res.status);
				if (res.ok)
					longest[name] = Math.max(
						longest[name],
						Math.round(performance.now() - started),
					);
				await new Promise((r) => setTimeout(r, 500));
			}
		};
		const members = Promise.all([member("add", add), member("edit", edit)]);
		const started = performance.now();
		const res = await run();
		const totalMs = Math.round(performance.now() - started);
		done = true;
		await members;
		expect(res.status, await res.text()).toBe(200);
		return { totalMs, otherWaitedMs: longest, otherFailed: failed };
	}

	it("turns on and off inside the commit's limit", async () => {
		// The rows are not sealed and uploaded here, which turn-on.pg.test.ts does:
		// the commit reads the vault's head only.
		await upload(phone, []);
		const rows = await exportAll(phone);
		expect(rows.length).toBeGreaterThan(EXPENSES);
		// The phone's own work, not the commit's.
		const digestText = await digest(rows);
		const on = await timed(() => turnOn(phone, digestText));
		expect(
			await adminDb.expense.count({ where: { userId: phone.userId } }),
		).toBe(0);
		await stage(phone, rows);
		const off = await timed(() => turnOff(phone, rows, { digestText }));
		console.info(
			`[switch] ${JSON.stringify({ expenses: EXPENSES, rows: rows.length, on, off })}`,
		);
		// Nobody else's write is lost to the wait.
		expect([on.otherFailed, off.otherFailed]).toEqual([[], []]);
		expect(Math.max(on.totalMs, off.totalMs)).toBeLessThan(
			30_000 * Math.max(1, EXPENSES / 10_000),
		);
	});
});
