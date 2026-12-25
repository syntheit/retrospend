/** Runs the parity scenario on Postgres and on a phone over the same rows, and keeps what each answered. */

import { SERVER_KEY_PREFIX } from "@retrospend/api-contract/common";
import { type FullRow, fullRow, HELD_TABLES } from "@retrospend/device-db";
import { vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import type { LedgerProfile } from "../device-ledger";
import { type ParitySize, seedParityLedger } from "../parity/ledger";
import { seedRest } from "../parity/seed-rest";
import { adminDb } from "../pg-harness";
import { cuidsIn, differences, normalizer } from "./compare";
import type { DeviceSide } from "./device-side";
import { routers } from "./routers";
import { type Answer, callerOf } from "./run-route";
import { type Given, type Hooks, type Point, scenario } from "./scenario";
import { seedMore } from "./seed-more";

export type Profile = LedgerProfile & {
	timeZone: string;
	/** Its number, in the ids both sides make. */
	ledger: number;
};

export const CLOCK = new Date("2026-10-15T15:00:00Z");

/** Runs `work` with Date at the scenario's instant, in a process whose own zone is `zone`. */
async function atClock<T>(zone: string, work: () => Promise<T>): Promise<T> {
	const before = process.env.TZ;
	process.env.TZ = zone;
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(CLOCK);
	// Each write has a 1 in 100 chance of deleting expired idempotency keys, on
	// one side and not the other. Once the clock moves a month, that shows.
	const random = Math.random;
	const never = vi
		.spyOn(Math, "random")
		.mockImplementation(() => 0.01 + random() * 0.99);
	try {
		return await work();
	} finally {
		never.mockRestore();
		vi.useRealTimers();
		process.env.TZ = before;
	}
}

/** Production runs in UTC. A phone is wherever its owner is, here a zone whose clocks change on November 1. */
const SERVER_ZONE = "UTC";
const PHONE_ZONE = "America/New_York";

const member = (model: string) =>
	(model[0] as string).toLowerCase() + model.slice(1);

type Reader = Record<
	string,
	{ findMany(args?: object): Promise<Record<string, unknown>[]> }
>;

/** Public rows, and identity rows the person sees by name on shared costs. */
const READ_WIDER: Readonly<Record<string, (ids: string[]) => object>> = {
	ExchangeRate: () => ({}),
	ExchangeRateHistory: () => ({}),
	User: (ids) => ({ where: { id: { in: ids } } }),
};

/** Every row a phone holds for a person: what row-level security lets them read, in wire form. */
export async function rowsOf(
	userId: string,
	seenUserIds: string[],
): Promise<FullRow[]> {
	const out: FullRow[] = [];
	for (const table of HELD_TABLES) {
		const wider = READ_WIDER[table];
		const read = (db: unknown) =>
			(db as Reader)[member(table)]?.findMany(
				wider?.([userId, ...seenUserIds]),
			) ?? Promise.resolve([]);
		const rows = wider
			? await read(adminDb)
			: await userTransaction(adminDb, userId, read);
		out.push(...rows.map((row) => fullRow(table, row)));
	}
	return out;
}

/** The last refusals, for an error that says why the scenario cannot go on. */
const lastRefusal = (answers: readonly Answer[]) =>
	answers
		.filter((a) => a.refused)
		.slice(-3)
		.map((a) => `${a.route} ${JSON.stringify(a.refused)}\n${a.stack}`)
		.join("\n");

export interface Ran {
	profile: Profile;
	userId: string;
	given: Omit<Given, keyof Hooks>;
	/** The rows both sides started from. */
	start: FullRow[];
	server: Answer[];
	/** The server's rows at each point the scenario keeps them. */
	kept: Kept;
}

/** All rows of one side, by the point of the scenario they were read at. */
export type Kept = Partial<Record<Point, FullRow[]>>;

/** Sets the clock both sides read, without waiting for it. */
const moveClock = (to: Date) => {
	vi.setSystemTime(to);
};

export async function runOnServer(
	profile: Profile,
	size: ParitySize,
): Promise<Ran> {
	const ledger = await seedParityLedger({
		seed: 7,
		size,
		profile,
		clocks: [CLOCK],
	});
	await seedRest(ledger);
	const { guestId } = await seedMore(ledger);
	const { userId, bobId } = ledger;
	const start = await rowsOf(userId, [bobId]);
	const given = {
		home: profile.home,
		today: "2026-10-15",
		bobId,
		hiddenProjectId: ledger.hiddenProjectId,
		guestId,
		envelopeIds: ledger.envelopeIds,
		rateIds: start
			.filter((r) => r.table === "ExchangeRate")
			.slice(0, 2)
			.map((r) => r.id),
	};
	const server: Answer[] = [];
	const kept: Kept = {};
	const call = callerOf(
		routers,
		{
			db: createUserScopedDb(userId),
			timeZone: profile.timeZone,
			userId,
			ledger: profile.ledger,
		},
		server,
	);
	await atClock(SERVER_ZONE, () =>
		scenario(call, () => lastRefusal(server), {
			...given,
			moveClock,
			keepRows: async (point) => {
				kept[point] = await rowsOf(userId, [bobId]);
			},
			dropBook: async () => {
				await adminDb.budget.deleteMany({ where: { userId } });
				await adminDb.budgetBook.deleteMany({ where: { createdById: userId } });
			},
		}),
	);
	return { profile, userId, given, start, server, kept };
}

/** Runs the scenario over the rows the phone holds. */
export async function runOnPhone(
	side: DeviceSide,
	{ profile, userId, given }: Pick<Ran, "profile" | "userId" | "given">,
): Promise<{ answers: Answer[]; kept: Kept }> {
	const answers: Answer[] = [];
	const kept: Kept = {};
	const db = side.client;
	const call = callerOf(
		side.routers,
		{ db, timeZone: profile.timeZone, userId, ledger: profile.ledger },
		answers,
	);
	const { budget, budgetBook } = db as Record<
		string,
		{ deleteMany(args: object): Promise<unknown> }
	>;
	await atClock(PHONE_ZONE, () =>
		scenario(call, () => lastRefusal(answers), {
			...given,
			moveClock,
			keepRows: async (point) => {
				kept[point] = await heldRows(side);
			},
			dropBook: async () => {
				await budget?.deleteMany({ where: { userId } });
				await budgetBook?.deleteMany({ where: { createdById: userId } });
			},
		}),
	);
	return { answers, kept };
}

/** Each call whose two answers differ, by route. */
export function mismatches(ran: Ran, phone: Answer[]): Map<string, string[]> {
	const known = cuidsIn(ran.start);
	const [a, b] = [normalizer(known), normalizer(known)];
	const out = new Map<string, string[]>();
	for (let i = 0; i < Math.max(ran.server.length, phone.length); i++) {
		const [x, y] = [ran.server[i], phone[i]];
		if (x?.route !== y?.route)
			throw new Error(
				`Call ${i}: ${x?.route} on the server, ${y?.route} on the phone`,
			);
		const shown = (side: Answer | undefined, walk: (v: unknown) => unknown) =>
			walk({ input: side?.input, body: side?.body, refused: side?.refused });
		const found = differences(shown(x, a), shown(y, b));
		if (!found.length || !x) continue;
		out.set(x.route, [
			...(out.get(x.route) ?? []),
			`call ${i} ${JSON.stringify(x.input)?.slice(0, 200)}\n    ${found.join("\n    ")}${y?.refused && !x.refused ? `\n${y.stack}` : ""}`,
		]);
	}
	return out;
}

/**
 * The marks of a book as the one thing its loader reads from them: the
 * earliest month they name. How many there are depends on their stamps, which
 * the server takes from the database's own clock and never from the frozen one
 * the phone runs on here: two writes of one instant share a mark on a phone.
 */
function dirtyMonths(rows: readonly FullRow[]): [string, unknown][] {
	const from = new Map<string, number>();
	for (const { table, row } of rows)
		if (table === "BudgetDirty")
			from.set(
				String(row.bookId),
				Math.min(
					from.get(String(row.bookId)) ?? 999_999,
					Number(row.fromMonth),
				),
			);
	return [...from].map(([book, month]) => [
		`BudgetDirty of ${book}`,
		{ month },
	]);
}

/**
 * What the undo of a write leaves (IdempotencyKey): a stash by its key, with
 * all it holds, and how many tokens were spent. A spent token's row is a digest
 * of the signed token, which has cuids of its own side in it, and nothing else;
 * what the token held is compared in the answer that gave it.
 */
function undoRows(rows: readonly FullRow[]): [string, unknown][] {
	const own = rows
		.filter((r) => r.table === "IdempotencyKey")
		.map(({ row: { id: _, ...row } }) => row);
	const spent = own.filter((row) =>
		String(row.key).startsWith(SERVER_KEY_PREFIX.undoSpend),
	);
	return [
		["IdempotencyKey of spent tokens", { count: spent.length }],
		...own
			.filter((row) => !spent.includes(row))
			.map((row): [string, unknown] => [`IdempotencyKey ${row.key}`, row]),
	];
}

const SHAPED = new Set(["BudgetDirty", "IdempotencyKey"]);

/** The rows that differ between two readings of one person's rows, by table and key. */
export function rowMismatches(
	start: readonly FullRow[],
	server: readonly FullRow[],
	phone: readonly FullRow[],
): string[] {
	const known = cuidsIn(start);
	const shaped = (rows: readonly FullRow[]) => {
		const walk = normalizer(known);
		const out = new Map<string, unknown>();
		const own = [
			...rows
				.filter((r) => !SHAPED.has(r.table))
				.map((r): [string, unknown] => [`${r.table} ${r.id}`, r.row]),
			...dirtyMonths(rows),
			...undoRows(rows),
		].sort(([a], [b]) => (a < b ? -1 : 1));
		for (const [key, row] of own) out.set(walk(key) as string, walk(row));
		return out;
	};
	const [a, b] = [shaped(server), shaped(phone)];
	return [...new Set([...a.keys(), ...b.keys()])].flatMap((key) => {
		const found = differences(a.get(key) ?? null, b.get(key) ?? null);
		return found.length ? [`${key}\n    ${found.join("\n    ")}`] : [];
	});
}

/** Every row a phone's database holds. */
export async function heldRows(side: DeviceSide): Promise<FullRow[]> {
	const db = side.db.client as Reader;
	const out: FullRow[] = [];
	for (const table of HELD_TABLES)
		for (const row of (await db[member(table)]?.findMany()) ?? [])
			out.push(fullRow(table, row));
	return out;
}
