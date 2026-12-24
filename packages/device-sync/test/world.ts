/**
 * Simulated phones of one protected account, with real crypto. The vault is a
 * backend: the real routes on Postgres (src/test/device-sync) or one in memory
 * for the unit run. A phone is its two stores: `open()` starts the
 * app on them. Faults are injected at the seams a phone really has: each write
 * to a store and each call to the vault.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { VaultChangesDto } from "@retrospend/api-contract/vault";
import { rowIdKey } from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import type { PrismaClient } from "~prisma";
import { wholeRow } from "../../device-server/test/whole-row";
import {
	type Action,
	type FullRow,
	type Host,
	type Issue,
	type Keys,
	memoryStore,
	type Outcome,
	openProtectedStore,
	type ProtectedStore,
	uploadAll,
} from "../src";
import { openHeld } from "../src/held";
import { newDeviceDb } from "./fake-db";
import { fakeHandlers } from "./fake-handlers";

export const p = await createWebPrimitives();

/** The key id wrapFixtureKey gives the account (vault-test-support.ts). */
const SEAL = {
	keyId: new Uint8Array(16).fill(7),
	key: new Uint8Array(32).fill(9),
};

export type Vault = Host["vault"];

export interface Backend {
	userId: string;
	vault: Vault;
	/** Records in a page of the feed; small, so a pull has several. */
	pageSize: number;
	/** Puts these records back as a restored server has them. */
	restore(records: VaultChangesDto["records"]): Promise<void>;
	/** Long enough for a rate limit or an open transaction to end. */
	settle(): Promise<void>;
}

/** The app stopped: everything after it fails too. */
export class Crash extends Error {}

const START = Date.parse("2026-12-24T12:00:00.000Z");

export type World = Awaited<ReturnType<typeof newWorld>>;
/** A row record's payload. */
export type SealedRow = { table: string; row: Record<string, unknown> };
export type NewWorld = () => Promise<World>;
export type Phone = ReturnType<World["phone"]>;

/** An account with two accounts, two envelopes, two categories and a due template, its vault filled by the upload. */
export async function newWorld(backend: Backend) {
	const { userId, vault, restore, settle } = backend;
	const keys: Keys = {
		sealWith: SEAL,
		find: (id: Uint8Array) =>
			id.every((b, i) => b === SEAL.keyId[i]) ? SEAL.key : undefined,
		idKey: rowIdKey(p, new Uint8Array(randomBytes(32))),
		userId,
	};
	let clock = START;
	const tick = () => {
		clock += 60_000;
		return new Date(clock).toISOString();
	};

	const shared: FullRow[] = [
		wholeRow("User", {
			id: userId,
			name: "A",
			username: "a",
			email: "a@x.invalid",
		}),
	];

	const baseHost = {
		vault,
		keys: () => keys,
		crypto: p,
		rows: { shared: async () => shared, rates: async () => [] as FullRow[] },
		handlers: fakeHandlers,
		newDb: newDeviceDb,
		timeZone: () => "America/Argentina/Buenos_Aires",
		now: () => clock,
		sleep: settle,
		warn: () => {},
	} satisfies Partial<Host>;

	const id = {
		cash: randomUUID(),
		bank: randomUUID(),
		book: randomUUID(),
		food: randomUUID(),
		fun: randomUUID(),
		red: randomUUID(),
		blue: randomUUID(),
		rent: randomUUID(),
		lunch: randomUUID(),
	};
	const rows = await firstRows(shared, userId, id);

	/** One phone. `faults` can be changed while it runs. */
	function phone() {
		const actions = memoryStore();
		let cache = memoryStore();
		const faults: Partial<Vault> & {
			/** Counts down over store writes and vault calls; at 0 the app stops, before that step. */
			crashIn?: number;
			/** The disk refuses this one write. */
			fullDisk?: boolean;
			locked?: boolean;
			rows?: Partial<Host["rows"]>;
			/** Runs instead of the handlers. */
			run?: Host["handlers"]["run"];
		} = {};
		let store: ProtectedStore | undefined;
		let life = 0;
		const warned: string[] = [];

		const copy = (): Keys => {
			const key = keys.sealWith.key.slice();
			return {
				...keys,
				idKey: keys.idKey.slice(),
				sealWith: { ...keys.sealWith, key },
				find: (id) => keys.find(id) && key,
			};
		};
		let mine = copy();

		const hostOf = (): Host => {
			const number = ++life;
			const step = () => {
				if (number !== life) throw new Crash("stopped");
				if (faults.crashIn !== undefined && --faults.crashIn < 0) {
					faults.crashIn = undefined;
					life++;
					throw new Crash("stopped");
				}
			};
			const now = cache;
			return {
				...baseHost,
				keys: () => (faults.locked ? null : mine),
				handlers: {
					run: (db, call) => (faults.run ?? fakeHandlers.run)(db, call),
				},
				rows: { ...baseHost.rows, ...faults.rows },
				warn: (what, detail) => void warned.push(`${what}: ${detail}`),
				vault: {
					changes: async (q) => {
						step();
						return (faults.changes ?? vault.changes)(q);
					},
					writes: async (w) => {
						step();
						return (faults.writes ?? vault.writes)(w);
					},
				},
				actions: {
					...actions,
					set: async (key, value) => {
						step();
						if (faults.fullDisk) throw new Error("disk full");
						return actions.set(key, value);
					},
					delete: async (key) => {
						step();
						return actions.delete(key);
					},
				},
				cache: {
					...now,
					commit: async (entries) => {
						step();
						return now.commit(entries);
					},
				},
			};
		};

		const self = {
			faults,
			actions,
			warned,
			cache: () => cache,
			/** Starts the app again on what the phone kept. */
			async restart(): Promise<void> {
				store = await openProtectedStore(hostOf());
			},
			/** The session ended: the key holder zeroes the keys and forgets them. */
			lock() {
				mine.idKey.fill(0);
				mine.sealWith.key.fill(0);
				faults.locked = true;
			},
			unlock() {
				mine = copy();
				faults.locked = false;
			},
			/** The system cleared the cache. */
			async wipeCache(): Promise<void> {
				cache = memoryStore();
				await self.restart();
			},
			get store() {
				if (!store) throw new Error("The app is not open");
				return store;
			},
			sync: () => self.store.sync(),
			issues: (): Promise<Issue[]> => self.store.issues(),
			do: (route: string, input: unknown, over: Partial<Action> = {}) =>
				self.store.write(action(route, input, over)),
			async read<T>(route: string, input: unknown = {}): Promise<T> {
				const out = await self.store.read({ route: route.split("."), input });
				if (!out.ok) throw new Error(out.error.code);
				return out.value as T;
			},
			/** Every confirmed row, by record. */
			async rows() {
				const { records } = await openHeld(cache);
				return Object.fromEntries(
					[...records]
						.filter(([, h]) => h.p?.row)
						.map(([key, h]): [string, SealedRow] => [key, h.p as never])
						.sort(),
				);
			},
		};
		return self;
	}

	const action = (
		route: string,
		input: unknown,
		over: Partial<Action> = {},
	): Action => ({
		key: randomUUID(),
		route: route.split("."),
		input,
		at: tick(),
		seed: randomBytes(32).toString("base64url"),
		...over,
	});

	type One = ReturnType<typeof phone>;
	/** A phone that has pulled the account. */
	async function opened(): Promise<One> {
		const one = phone();
		await one.restart();
		await one.sync();
		return one;
	}

	return {
		backend,
		userId,
		keys,
		vault,
		restore,
		shared,
		baseHost,
		id,
		rows,
		tick,
		action,
		phone,
		upload: (from: readonly WireRecord[] = rows) => uploadAll(baseHost, from),
		/** The account protected, and that many phones that have pulled it. */
		async phones<N extends 1 | 2>(count: N) {
			await uploadAll(baseHost, rows);
			const first = await opened();
			const made = count === 1 ? [first] : [first, await opened()];
			return made as unknown as N extends 1 ? [One] : [One, One];
		},
		/** What a phone that has never seen this account pulls. */
		fresh: opened,
	};
}

async function firstRows(
	shared: FullRow[],
	userId: string,
	id: Record<string, string>,
): Promise<WireRecord[]> {
	const db = newDeviceDb();
	db.load(shared);
	const client = db.client as unknown as PrismaClient;
	const from = db.begin();
	const at = new Date(START - 86_400_000);
	const stamps = { createdAt: at, updatedAt: at };
	for (const name of ["cash", "bank"])
		await client.assetAccount.create({
			data: {
				id: id[name],
				userId,
				name,
				type: "CASH",
				currency: "ARS",
				balance: "1000",
				countedUnits: "0",
				...stamps,
			},
		});
	for (const [name, color] of [
		["red", "rose"],
		["blue", "blue"],
	] as const)
		await client.category.create({
			data: { id: id[name], userId, name, color: color as "blue" },
		});
	await client.budgetBook.create({
		data: {
			id: id.book as string,
			currency: "ARS",
			startDate: at,
			startMonth: 202612,
			createdById: userId,
			...stamps,
		},
	});
	for (const [sortOrder, name] of ["food", "fun"].entries())
		await client.envelope.create({
			data: {
				id: id[name],
				bookId: id.book as string,
				name,
				sortOrder,
				...stamps,
			},
		});
	await client.budgetMovement.create({
		data: {
			id: randomUUID(),
			bookId: id.book as string,
			month: 202612,
			toEnvelopeId: id.food,
			amount: "100",
			kind: "ASSIGN",
			actorUserId: userId,
			createdAt: at,
		},
	});
	await client.recurringTemplate.create({
		data: {
			id: id.rent,
			userId,
			name: "Rent",
			amount: "250000",
			currency: "ARS",
			frequency: "MONTHLY",
			nextDueDate: new Date("2026-12-24T00:00:00.000Z"),
			...stamps,
		},
	});
	await client.expense.create({
		data: {
			id: id.lunch,
			userId,
			title: "Lunch",
			amount: "12.5",
			currency: "ARS",
			date: new Date("2026-12-23T12:00:00.000Z"),
			amountInUSD: "0",
			exchangeRate: "1",
			pricingSource: "test",
			...stamps,
		},
	});
	return db
		.changesSince(from)
		.flatMap(({ table, after }) =>
			after && table !== "BudgetDirty"
				? [{ table, row: after } as unknown as WireRecord]
				: [],
		);
}

/** The outcome's value, or a failure that names the refusal. */
export function ok<T = Record<string, unknown>>(outcome: Outcome): T {
	if (!outcome.ok) throw new Error(`Refused: ${outcome.error.code}`);
	return outcome.value as T;
}
