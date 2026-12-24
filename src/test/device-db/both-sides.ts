/** Runs the parity scenario on Postgres and on a phone over the same rows, and keeps what each answered. */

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
import { type Given, scenario } from "./scenario";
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
	try {
		return await work();
	} finally {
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
	given: Omit<Given, "dropBook">;
	/** The rows both sides started from. */
	start: FullRow[];
	server: Answer[];
	/** The rows the server ended with. */
	end: FullRow[];
}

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
	await seedMore(ledger);
	const { userId, bobId } = ledger;
	const start = await rowsOf(userId, [bobId]);
	const given = {
		home: profile.home,
		today: "2026-10-15",
		bobId,
		hiddenProjectId: ledger.hiddenProjectId,
		envelopeIds: ledger.envelopeIds,
		rateIds: start
			.filter((r) => r.table === "ExchangeRate")
			.slice(0, 2)
			.map((r) => r.id),
	};
	const server: Answer[] = [];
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
			dropBook: async () => {
				await adminDb.budget.deleteMany({ where: { userId } });
				await adminDb.budgetBook.deleteMany({ where: { createdById: userId } });
			},
		}),
	);
	const end = await rowsOf(userId, [bobId]);
	return { profile, userId, given, start, server, end };
}

/** Runs the scenario over the rows the phone holds. */
export async function runOnPhone(
	side: DeviceSide,
	{ profile, userId, given }: Omit<Ran, "server" | "start" | "end">,
	answers: Answer[] = [],
): Promise<Answer[]> {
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
			dropBook: async () => {
				await budget?.deleteMany({ where: { userId } });
				await budgetBook?.deleteMany({ where: { createdById: userId } });
			},
		}),
	);
	return answers;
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

/** Tables a request leaves behind that a phone does not: keys of requests, and marks a read clears. */
const NOT_COMPARED = new Set(["IdempotencyKey", "BudgetDirty"]);

/** The person's rows that ended differently, by table and key. */
export function rowMismatches(ran: Ran, phone: readonly FullRow[]): string[] {
	const known = cuidsIn(ran.start);
	const shaped = (rows: readonly FullRow[]) => {
		const walk = normalizer(known);
		const out = new Map<string, unknown>();
		const own = rows
			.filter((r) => !NOT_COMPARED.has(r.table))
			.map((r) => [`${r.table} ${r.id}`, r.row] as const)
			.sort(([a], [b]) => (a < b ? -1 : 1));
		for (const [key, row] of own) out.set(walk(key) as string, walk(row));
		return out;
	};
	const [a, b] = [shaped(ran.end), shaped(phone)];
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
