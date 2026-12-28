/**
 * Somebody is taken off a project at the moment they turn Advanced protection
 * on, with the real commit: whichever goes first, both go through and what the
 * phone seals says where the project counted. The book is
 * __tests__/bariloche.ts on January 2, with December not closed yet and closes
 * from before they kept where projects counted.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	stage,
	turnOff,
	turnOn,
	upload,
} from "~/server/api/v1/protection/__tests__/switch-phone";
import { createUserScopedDb } from "~/server/db";
import { removeParticipant } from "~/server/services/project/members.service";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { closeGates, openGates, overlap } from "~/test/attack/overlap";
import { adminDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { bariloche, closes, type World } from "./__tests__/bariloche";
import { getMonth } from "./read.service";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 60_000 });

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

beforeAll(openGates);
afterEach(() => vi.useRealTimers());
afterAll(async () => {
	await closeGates();
	await cleanUpKeys();
});

const takeOff = (w: World) =>
	removeParticipant(createUserScopedDb(w.sam), { userId: w.sam }, "ORGANIZER", {
		projectId: w.project,
		participantType: "user",
		participantId: w.userId,
	});
const isMember = async (w: World) =>
	(await adminDb.projectParticipant.count({
		where: { projectId: w.project, participantId: w.userId },
	})) > 0;
const booksOf = (w: World) =>
	adminDb.budgetBook.count({ where: { createdById: w.userId } });
const stateOf = async (w: World) =>
	(await adminDb.user.findUniqueOrThrow({ where: { id: w.userId } }))
		.protectionState;

/** Everything sealed and uploaded, one request away from turning on. */
async function sealed(phone: Phone): Promise<WireRecord[]> {
	const rows = await exportAll(phone);
	await upload(phone, rows);
	return rows;
}
async function ready() {
	const w = await bariloche();
	await addKeys(w.userId);
	await adminDb.$executeRaw`UPDATE month_close SET summary = summary - 'projects' WHERE "bookId" = ${w.bookId}`;
	vi.setSystemTime(new Date("2027-01-02T15:00:00Z"));
	const phone = await newPhone(w.userId);
	return { w, phone, rows: await sealed(phone) };
}

describe("taking somebody off a project while they turn protection on", () => {
	/** Waits until `n` transactions of this database wait for a lock. */
	const waiting = (n: number) =>
		vi.waitFor(
			async () => {
				const [row] = await adminDb.$queryRaw<{ n: number }[]>`
					SELECT count(*)::int AS n FROM pg_stat_activity
					WHERE datname = current_database() AND wait_event_type = 'Lock'`;
				expect(row?.n).toBe(n);
			},
			{ timeout: 15_000, interval: 20 },
		);

	it("their commit holds the account and not the rows yet: both go through", async () => {
		const { w, phone, rows } = await ready();
		const gate = new Client({ connectionString: process.env.DATABASE_URL });
		await gate.connect();
		try {
			// Holds the commit between its first lock and the rows (turn-on.ts, lockVault).
			await gate.query("BEGIN");
			await gate.query(
				`SELECT 1 FROM "protection_key_set" WHERE "userId" = $1 FOR UPDATE`,
				[w.userId],
			);
			const on = turnOn(phone, await digest(rows));
			await waiting(1);
			const off = takeOff(w);
			await waiting(2);
			await gate.query("COMMIT");
			expect(await off).toEqual({ success: true });
			expect((await on).status).toBe(200);
		} finally {
			await gate.end();
		}
		expect(await stateOf(w)).toBe("ON");
		expect(await isMember(w)).toBe(false);
		expect(await booksOf(w)).toBe(0);
	});

	it("the removal is written and not committed: they seal what it kept", async () => {
		const { w, phone, rows } = await ready();
		const text = await digest(rows);
		const race = await overlap(
			w.sam,
			() => takeOff(w),
			() => turnOn(phone, text),
		);
		expect(race.waited).toBe(true);
		expect(await race.second.json()).toMatchObject({
			code: "protection_rows_changed",
		});
		expect(await isMember(w)).toBe(false);

		const again = await sealed(phone);
		expect((await turnOn(phone, await digest(again))).status).toBe(200);
		const at = { [w.project]: w.viaje };
		const of = (table: string) =>
			again.filter((r) => r.table === table).map((r) => r.row);
		expect(of("BudgetBook")).toMatchObject([
			{ leftProjects: { months: { 202612: at } } },
		]);
		expect(
			of("MonthClose")
				.map(({ month, summary }) => [
					month,
					(summary as { projects?: object }).projects,
				])
				.sort(),
		).toEqual([
			[202609, at],
			[202610, {}],
			[202611, {}],
		]);
	});

	it("what it kept comes back with a turn-off, December closes with it, and what a phone noted goes", async () => {
		const { w, phone } = await ready();
		await takeOff(w);
		const rows = (await sealed(phone)).map((r) =>
			r.table === "BudgetBook"
				? {
						...r,
						row: {
							...r.row,
							leftProjects: {
								...(r.row.leftProjects as object),
								seen: { old: { projectId: w.project, envelopeId: w.comida } },
							},
						},
					}
				: r,
		);
		expect(
			(await turnOn(phone, await digest(await exportAll(phone)))).status,
		).toBe(200);
		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
		await getMonth(w.userId);
		const december = (await closes(w)).at(-1);
		expect(december).toMatchObject({
			month: 202612,
			projects: { [w.project]: w.viaje },
			left: { [w.viaje]: 130_000, [w.comida]: 100_000 },
		});
		expect(
			await adminDb.budgetBook.findUnique({
				where: { id: w.bookId },
				select: { leftProjects: true },
			}),
		).toEqual({ leftProjects: null });
	});

	it("once they are on, it goes through and leaves nothing of theirs on the server", async () => {
		const { w, phone, rows } = await ready();
		expect((await turnOn(phone, await digest(rows))).status).toBe(200);
		expect(await takeOff(w)).toEqual({ success: true });
		expect(await isMember(w)).toBe(false);
		expect(await booksOf(w)).toBe(0);
	});
});
