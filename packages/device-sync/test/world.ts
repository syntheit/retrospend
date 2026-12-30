/**
 * Simulated phones of one protected account, with real crypto. The vault is a
 * backend: the real routes on Postgres (src/test/device-sync) or one in memory
 * for the unit run. A phone is its two stores: `open()` starts the
 * app on them. Faults are injected at the seams a phone really has: each write
 * to a store and each call to the vault.
 */
import { createHash, randomBytes } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { VaultWriteDto } from "@retrospend/api-contract/vault";
import {
	encodeSealed,
	NOT_CONTENT,
	RECORD_SCHEMA_VERSION,
	recordPrint,
	rowIdKey,
	sealRecord,
	setSumKey,
	VAULT_ENTITIES,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import type { PrismaClient } from "~prisma";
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
	type Receipt,
	uploadAll,
} from "../src";
import { createChecksum } from "../src/checksum";
import { type Held, openHeld } from "../src/held";
import { LEASE_MS, onlyRead } from "../src/lease";
import { labelOf, newPeriod, periodIn } from "../src/period";
import { pullPages } from "../src/pull";
import {
	headId,
	openWire,
	type Payload,
	sealHead,
	sealOf,
	type WireRecordDto,
	type Words,
	withWords,
} from "../src/records";
import { seenAfter } from "../src/sealing";
import type { Backend, Vault } from "./backend";
import { newDeviceDb, wholeRow } from "./fake-db";
import { fakeHandlers } from "./fake-handlers";

export const p = await createWebPrimitives();

/** The key id wrapFixtureKey gives the account (vault-test-support.ts). */
const SEAL = {
	keyId: new Uint8Array(16).fill(7),
	key: new Uint8Array(32).fill(9),
};

export type { Backend, Vault };

/**
 * Every name a record or a head has at its top. Two apps print a content alike
 * only when both know which names are none of it (crypto vault-record.ts), so a
 * new one is either a part of the content for good, or needs a new schema. One
 * that is not here fails the suite that sealed it (`learn`).
 */
const CONTENT = [
	...["table", "row", "times", "id", "deleted", "accountId", "givenUp"],
];
const NAMES: Record<"row" | "head", ReadonlySet<string>> = {
	row: new Set([...CONTENT, ...NOT_CONTENT]),
	head: new Set([
		...["period", "phones", "counts", "seals", "sum", "mended", "unproven"],
	]),
};

/** The app stopped: everything after it fails too. */
export class Crash extends Error {}

const START = Date.parse("2026-12-24T12:00:00.000Z");

export type World = Awaited<ReturnType<typeof newWorld>>;
/** A row record's payload. */
export type SealedRow = { table: string; row: Record<string, unknown> };
export type NewWorld = () => Promise<World>;
export type Phone = ReturnType<World["phone"]>;

/** An account with two accounts, two envelopes, two categories and a due template, its vault filled by the upload. */
export async function newWorld(
	backend: Backend,
	/** Gives the bytes of every key and id, so a round can be made again. */
	draw: (n: number) => Uint8Array = randomBytes,
) {
	const randomUUID = () =>
		Buffer.from(draw(16))
			.toString("hex")
			.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
	const { userId, vault, restore, settle } = backend;
	const accountKey = new Uint8Array(draw(32));
	const keys: Keys = {
		sealWith: SEAL,
		find: (id: Uint8Array) =>
			id.every((b, i) => b === SEAL.keyId[i]) ? SEAL.key : undefined,
		idKey: rowIdKey(p, accountKey),
		sumKey: setSumKey(p, accountKey),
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

	/** What the server has of the rates; `rate` adds one. */
	const rates: FullRow[] = [];
	const rate = (value: string) => {
		const at = tick();
		const rateId = randomUUID();
		rates.push({
			table: "ExchangeRate",
			id: rateId,
			row: {
				id: rateId,
				date: at,
				currency: "ARS",
				type: `t${rates.length}`,
				rate: value,
				createdAt: at,
				updatedAt: at,
			},
		});
	};
	rate("1000");

	/** What the server says of protection; a test may change it. */
	const protection: { state: "ON" | "OFF"; receipts: Receipt[] } = {
		state: "ON",
		receipts: [],
	};
	const baseHost = {
		vault,
		protection: async () => ({ ...protection }),
		keys: () => keys,
		crypto: { ...p, randomBytes: draw },
		rows: {
			shared: async () => shared,
			rates: async () => [...rates],
		},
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
	const rows = await firstRows(shared, userId, id, randomUUID());

	const everyPhone: { unlock(): void }[] = [];
	/** What each sealing that anybody could open says, as its version and print, by its name. */
	const said = new Map<string, string>();
	/** Names a test puts in as a later app would. */
	const strange = new Set<string>();
	/** Notes what a record says. Answers what is wrong with it. */
	const learn = (wire: WireRecordDto): Error | undefined => {
		const opened = openWire(p, keys, wire);
		if (!("payload" in opened)) return;
		said.set(sealOf(wire), `${wire.version}:${recordPrint(p, opened.payload)}`);
		const known = NAMES[wire.id === headId(p, keys) ? "head" : "row"];
		const other = Object.keys(opened.payload).filter(
			(name) => !known.has(name) && !strange.has(name),
		);
		if (other.length > 0)
			return new Error(`A name nobody decided on: ${other.join()}`);
	};
	/** The movements the host was asked about, as they were given. */
	const movesAsked: FullRow["row"][] = [];
	/** One phone. `faults` can be changed while it runs. */
	function phone() {
		const actions = memoryStore();
		let cache = memoryStore();
		/** Where no backup of the phone looks. `isKept`: the name of its uploads is kept there too, as on an iPhone; read when the app starts. */
		const outside: {
			isKept: boolean;
			name: string | null;
			isBroken?: boolean;
		} = {
			isKept: false,
			name: null,
		};
		const faults: Partial<Vault> & {
			/** Counts down over store writes and vault calls; at 0 the app stops, before that step. */
			crashIn?: number;
			/** Counts down over store writes; at 0 the disk refuses one and the app goes on. */
			diskIn?: number;
			/** Runs before each write to a store and each call to the vault: the app may sleep there. */
			nap?: () => Promise<void>;
			/** The disk refuses every action. */
			fullDisk?: boolean;
			locked?: boolean;
			/** A host that cannot preview what this package writes itself; read when the app starts. */
			noPreview?: boolean;
			/** The server does not say what it has of protection. */
			noProtection?: boolean;
			/** Every handler refuses, as after a change this phone cannot see the reason of. */
			refuse?: boolean;
			rows?: Partial<Host["rows"]>;
			/** Runs instead of the handlers. */
			run?: Host["handlers"]["run"];
		} = {};
		/**
		 * A check that failed inside a call to the vault. The phone takes it for a
		 * lost connection, so its next sync reports it instead.
		 */
		let failed: Error | undefined;
		const noting = <T>(call: Promise<T>): Promise<T> =>
			call.catch((error) => {
				if (error?.name === "AssertionError") failed ??= error;
				throw error;
			});
		let store: ProtectedStore | undefined;
		let life = 0;
		/** What the server gave this phone, each as its record, version and the name of its sealing. */
		const given = new Set<string>();
		/** Every record it holds says of itself what is true (`Held.seal`, `own`). */
		async function requireTrueSeals(): Promise<void> {
			const { records } = await openHeld(onlyRead(cache));
			for (const [id, held] of records) {
				const why = wrongSeal(id, held);
				if (why) throw new Error(`${why}: ${id} ${JSON.stringify(held)}`);
			}
		}
		/** How many marks are listed: one while the head it holds has the mark, and none otherwise. */
		async function requireMark(isInStep: boolean): Promise<number> {
			const listed = (await self.store.issues()).filter(
				({ kind }) => kind === "unproven",
			).length;
			const { records } = await openHeld(onlyRead(cache));
			const mark = records.get(headId(p, keys))?.p?.unproven;
			const wanted = typeof mark === "string" ? 1 : 0;
			if (isInStep && !faults.locked && listed !== wanted)
				throw new Error(`Lists ${listed} marks, and the head has ${wanted}`);
			return listed;
		}
		function wrongSeal(
			id: string,
			{ v, s, seal, own, p: mine, theirs, had, fix, bad }: Held,
		): string | null {
			if (s === 0 && seal.name) return "Names a sealing the server has not";
			// The head is gone, and this phone, without its cache, knows only the period.
			if (bad === "missing" && v === 0 && !mine?.seals && mine?.period)
				return own?.name === "" ? null : "Names a sealing nobody gave";
			if (s > 0 && !given.has(`${id} ${s} ${seal.name}`))
				return "Names a sealing the server never gave";
			const isOf = (of: typeof seal, content: Payload) => {
				const now = said.get(of.name)?.split(":")[1];
				return now === recordPrint(p, content);
			};
			// A leg may go back as the deletion its entry's one means for it, and wait
			// for a word again when its record is damaged once more before that.
			const isLeft = (fix === "put_back" || bad) && mine?.deleted === true;
			if (own && mine && !isLeft && !isOf(own, mine))
				return "Holds a copy that is of another sealing";
			if (own && id !== headId(p, keys) && own.seen[0] !== said.get(own.name))
				return "Does not name the version its copy is of";
			if (had && !isOf(had.own, had.p))
				return "Holds a leg that is of another sealing";
			if (!own && mine && theirs && fix !== "rewrite")
				return "Does not say which sealing its copy is of";
			if (!own && mine && !isOf(seal, theirs ?? mine))
				return "Holds something else than the server gave";
			return null;
		}
		const warned: string[] = [];

		const copy = (): Keys => {
			const key = keys.sealWith.key.slice();
			return {
				...keys,
				idKey: keys.idKey.slice(),
				sumKey: keys.sumKey.slice(),
				sealWith: { ...keys.sealWith, key },
				find: (id) => keys.find(id) && key,
			};
		};
		let mine = copy();

		/** `extra`: another opener beside the app, as the background task is; faults of the disk are the app's. */
		const hostOf = (extra = false): Host => {
			const number = extra ? -1 : ++life;
			const step = () => {
				if (extra) return;
				if (number !== life) throw new Crash("stopped");
				if (faults.crashIn !== undefined && --faults.crashIn < 0) {
					faults.crashIn = undefined;
					life++;
					throw new Crash("stopped");
				}
			};
			const disk = () => {
				step();
				if (extra) return;
				if (faults.diskIn !== undefined && --faults.diskIn < 0) {
					faults.diskIn = undefined;
					throw new Error("disk full");
				}
			};
			const now = cache;
			return {
				...baseHost,
				keys: () => (faults.locked ? null : mine),
				protection: async () => {
					if (faults.noProtection) throw new TypeError("no answer");
					return baseHost.protection();
				},
				rows: {
					shared: () => (faults.rows?.shared ?? baseHost.rows.shared)(),
					rates: () => (faults.rows?.rates ?? baseHost.rows.rates)(),
				},
				handlers: {
					run: async (db, one) =>
						faults.refuse
							? { ok: false, error: { code: "moody", status: 409 } }
							: (faults.run ?? fakeHandlers.run)(db, one),
					checkMove: (db, call) => {
						movesAsked.push(call.row);
						return fakeHandlers.checkMove?.(db, call) as Promise<Outcome>;
					},
					preview: faults.noPreview ? undefined : fakeHandlers.preview,
				},
				warn: (what, detail) => void warned.push(`${what}: ${detail}`),
				vault: {
					changes: async (q) => {
						if (!extra) await faults.nap?.();
						step();
						const page = await noting((faults.changes ?? vault.changes)(q));
						for (const wire of page.records) {
							given.add(`${wire.id} ${wire.version} ${sealOf(wire)}`);
							failed ??= learn(wire);
						}
						return page;
					},
					writes: async (w) => {
						if (!extra) await faults.nap?.();
						step();
						for (const { baseVersion, ...write } of w.writes)
							failed ??= learn({
								...write,
								version: baseVersion + 1,
								deletedAt: null,
							});
						return noting((faults.writes ?? vault.writes)(w));
					},
				},
				actions: {
					...actions,
					set: async (key, value) => {
						if (!extra) await faults.nap?.();
						disk();
						if (faults.fullDisk && !extra) throw new Error("disk full");
						return actions.set(key, value);
					},
					swap: async (key, from, to) => {
						if (!extra) await faults.nap?.();
						disk();
						if (faults.fullDisk && !extra) throw new Error("disk full");
						return actions.swap(key, from, to);
					},
					delete: async (key) => {
						if (!extra) await faults.nap?.();
						disk();
						return actions.delete(key);
					},
				},
				...(outside.isKept && {
					name: {
						get: async () => {
							if (outside.isBroken) throw new Error("nothing outside");
							return outside.name;
						},
						set: async (name) => {
							disk();
							if (outside.isBroken) throw new Error("nothing outside");
							outside.name = name;
						},
					},
				}),
				cache: {
					...now,
					commit: async (entries, turn) => {
						if (!extra) await faults.nap?.();
						disk();
						return now.commit(entries, turn);
					},
				},
			};
		};

		const self = {
			faults,
			actions,
			outside,
			warned,
			cache: () => cache,
			/** Starts the app again on what the phone kept. */
			async restart(): Promise<void> {
				// Long enough for the lease of the one that died to run out.
				clock += LEASE_MS + 1;
				store = await openProtectedStore(hostOf());
			},
			/** A second opener of the same stores. */
			second: () => openProtectedStore(hostOf(true)),
			/** The session ended: the key holder zeroes the keys and forgets them. */
			lock() {
				mine.idKey.fill(0);
				mine.sumKey.fill(0);
				mine.sealWith.key.fill(0);
				faults.locked = true;
			},
			unlock() {
				mine = copy();
				faults.locked = false;
			},
			/** The phone is put back to a backup of its actions (`actions.entries("")`), which has nothing of what is outside. */
			async putBack(backup: [key: string, value: string][]): Promise<void> {
				for (const [key] of await actions.entries(""))
					await actions.delete(key);
				for (const [key, value] of backup) await actions.set(key, value);
				outside.name = null;
				await self.wipeCache();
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
			/** The keys of the actions it keeps; a number may also be a mark (action-log.ts). */
			async kept(): Promise<string[]> {
				const all = await actions.entries("action:");
				return all.flatMap(([key, value]) =>
					"action" in JSON.parse(value) ? [key] : [],
				);
			},
			async sync() {
				const result = await self.store.sync();
				if (failed) throw failed;
				await requireTrueSeals();
				const marks = await requireMark(result.status === "ok");
				return { ...result, issues: result.issues - marks };
			},
			/**
			 * What is listed beside the mark of a head that nobody vouches for: that one
			 * stays for good, and is held to the head after every sync here, so no test
			 * has to name it. `store.issues` has it.
			 */
			issues: async (): Promise<Issue[]> =>
				(await self.store.issues()).filter(({ kind }) => kind !== "unproven"),
			/** The person looks at the list and acts on what it says of this id. */
			async kindOf(id: string): Promise<Issue["kind"]> {
				const found = (await self.issues()).find((i) => i.id === id);
				return found?.kind ?? "refused";
			},
			discard: async (id: string) => {
				const found = (await self.issues()).find((i) => i.id === id);
				const seen = found?.kind === "check_balance" ? found.seen : undefined;
				return self.store.discard(id, found?.kind ?? "refused", seen);
			},
			retry: async (id: string) => self.store.retry(id, await self.kindOf(id)),
			do: (route: string, input: unknown, over: Partial<Action> = {}) =>
				self.store.write(action(route, input, over)),
			async read<T>(route: string, input: unknown = {}): Promise<T> {
				const out = await self.store.read({ route: route.split("."), input });
				if (!out.ok) throw new Error(out.error.code);
				return out.value as T;
			},
			/** Every confirmed row, by record. */
			async rows() {
				const { records } = await openHeld(onlyRead(cache));
				return Object.fromEntries(
					[...records]
						.filter(([, h]) => h.p?.row)
						.map(([key, h]): [string, SealedRow] => [key, h.p as never])
						.sort(),
				);
			},
		};
		everyPhone.push(self);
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
		seed: Buffer.from(draw(32)).toString("base64url"),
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

	/** Drawn apart from the round's own numbers, so what is written past the phones is the same bytes again too. */
	let drawn = 0;
	const own = {
		...p,
		randomBytes: (n: number) =>
			new Uint8Array(
				createHash("sha512").update(`past the phones ${drawn++}`).digest(),
			).slice(0, n),
	};

	/** A record as whoever has the keys could seal it, also in a way that no app of this schema would. */
	function sealAny(
		id: string,
		base: number,
		record: Payload,
		by: { randomBytes(n: number): Uint8Array } = p,
		sealWith = keys.sealWith,
	): VaultWriteDto {
		const place = { ...VAULT_ENTITIES.row, userId, recordId: id };
		const context = { ...place, version: base + 1 };
		const all = { ...p, ...by };
		const bytes = sealRecord(
			all,
			sealWith,
			context,
			RECORD_SCHEMA_VERSION,
			record,
		);
		return {
			id,
			...VAULT_ENTITIES.row,
			baseVersion: base,
			ciphertext: encodeSealed(bytes),
		};
	}

	/** Records written past any phone, with a head that speaks of them as a phone's upload would. */
	async function put(
		records: Record<string, Payload | VaultWriteDto>,
		more: Payload = {},
	) {
		const now = new Map<string, Held>();
		for (const record of [...Object.values(records), more])
			if (!("ciphertext" in record))
				for (const name of Object.keys(record)) strange.add(name);
		const head = headId(p, keys);
		let last: Payload = {};
		for (const wire of (await pullPages({ vault }, undefined)).wires) {
			const opened = openWire(p, keys, wire);
			const { payload = null, seen = [] } =
				"payload" in opened ? opened : { payload: null };
			const seal = { name: sealOf(wire), seen };
			const { version } = wire;
			const held = { v: version, s: version, seal, own: null, p: payload };
			now.set(wire.id, held);
			if (wire.id === head && payload) last = payload;
		}
		const era = labelOf(p, periodIn(last) ?? newPeriod(own));
		const writes = Object.entries(records).map(([id, record]) =>
			"ciphertext" in record
				? (record as VaultWriteDto)
				: sealAny(
						id,
						now.get(id)?.s ?? 0,
						withWords(record as Payload, {
							era,
							seen: seenAfter(p, now.get(id)),
						}),
						own,
					),
		);
		const base = now.get(head)?.s ?? 0;
		const { sums } = createChecksum(p, () => keys).after(
			last.seals ? { payload: last, isServers: true } : null,
			now,
			writes.map((write) => ({ id: write.id, seal: sealOf(write) })),
		);
		writes.push(sealHead(own, keys, base, { ...last, ...sums, ...more }));
		await vault.writes({ writes });
	}

	/** What a new record of this vault says beside its payload. */
	async function words(): Promise<Words> {
		const id = headId(p, keys);
		const { wires } = await pullPages({ vault }, undefined);
		const head = wires.find((wire) => wire.id === id);
		const opened = head && openWire(p, keys, head);
		const now = opened && "payload" in opened ? periodIn(opened.payload) : "";
		return { era: labelOf(p, now ?? ""), seen: [] };
	}

	return {
		backend,
		protection,
		put,
		words,
		sealAny,
		strange,
		rate,
		rates,
		/** Every record of the vault as the feed gives it. */
		pulled: async () => (await pullPages({ vault }, undefined)).wires,
		userId,
		keys,
		vault,
		restore,
		shared,
		baseHost,
		id,
		rows,
		tick,
		/** Time passes. */
		wait(ms: number) {
			clock += ms;
		},
		movesAsked,
		action,
		phone,
		/** Protection turned off and on again: other keys, and an empty vault filled from the rows. */
		async newKeySet() {
			const next = new Uint8Array(draw(32));
			keys.idKey = rowIdKey(p, next);
			keys.sumKey = setSumKey(p, next);
			await restore([]);
			await uploadAll(baseHost, rows);
			for (const one of everyPhone) one.unlock();
		},
		upload: (from: readonly WireRecord[] = rows, period?: string) =>
			uploadAll(baseHost, from, { period }),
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
	movementId: string,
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
			id: movementId,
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
