// The interfaces between the phone's packages for a protected account
// (docs/roadmap/e2ee-plan-2026-12-24.md, "Frozen interfaces"). This file owns
// them; device-db, device-server and the app import them from here. A name may
// gain a field and never lose or change one.
import type {
	VaultChangesDto,
	VaultWritesDto,
} from "@retrospend/api-contract/vault";
import type { Primitives, RecordKey } from "@retrospend/crypto";

/** One personal write a person (or a background job) asked for. The durable unit. */
export interface Action {
	/** The idempotency key; also the outbox entry's key. */
	key: string;
	/** Contract path, for example ["expenses", "create"]. */
	route: readonly string[];
	/** The validated contract input. */
	input: unknown;
	/** ISO time; the clock every replay sees. */
	at: string;
	/** 32 random bytes, base64url; every id and token made during a run comes from it. */
	seed: string;
	/** Set for work the phone does by itself. */
	job?: "post" | "freeze" | "close";
}

export type Refusal = { code: string; status: number; data?: unknown };
export type Outcome =
	| { ok: true; value: unknown }
	| { ok: false; error: Refusal };

/** Provided by packages/device-server: runs a real handler over a device database. */
export interface Handlers {
	run(
		db: DeviceDb,
		call: {
			route: readonly string[];
			input: unknown;
			at: string;
			seed: string;
			userId: string;
			timeZone: string;
		},
	): Promise<Outcome>;
}

/** Provided by packages/device-db. */
export interface DeviceDb {
	/** The Prisma-shaped client the services get. */
	readonly client: unknown;
	/** Adds or replaces rows; no triggers, no checks. */
	load(rows: Iterable<FullRow>): void;
	begin(): DeviceTx;
	/** Net change per row since `tx` began, triggers included. */
	changesSince(tx: DeviceTx): RowChange[];
}

/**
 * A snapshot of every table. Snapshots nest: a rollback puts the tables back
 * as they were at `begin`, whatever was committed in between, and a commit
 * keeps them. Either one ends the snapshot and every later one.
 */
export interface DeviceTx {
	commit(): void;
	rollback(): void;
}

/** Every column, in the inventory's wire form; a table outside the inventory as JSON, times as ISO text. */
export interface FullRow {
	table: string;
	id: string;
	row: Record<string, unknown>;
}

export interface RowChange {
	table: string;
	id: string;
	before: FullRow["row"] | null;
	after: FullRow["row"] | null;
}

export type SyncResult = {
	pulled: number;
	/** Actions the server now holds. */
	sent: number;
	issues: number;
	/** `offline`: the server did not take everything; call again later. */
	status: "ok" | "offline" | "locked";
};

/** Provided by packages/device-sync. */
export interface ProtectedStore {
	/** Over confirmed rows plus pending actions. */
	read(call: { route: readonly string[]; input: unknown }): Promise<Outcome>;
	/** Durable before it answers; the same key gives the same outcome. */
	write(action: Action): Promise<Outcome>;
	/** Always one that starts after the call: a sync already on its way may have read before a write it should show. */
	sync(): Promise<SyncResult>;
	issues(): Promise<Issue[]>;
	/** An action: run it again. A record: send this phone's copy, or read the server's again when there is none to send. */
	retry(id: string): Promise<Outcome>;
	/** An action: drop it. A record: take the server's copy at the next sync. */
	discard(id: string): Promise<void>;
	/** What the router must still know after a restart. Durable before `set` and `delete` answer. */
	notes: {
		all(): Promise<[key: string, value: unknown][]>;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
	};
	/** Confirmed or pending rows changed: refresh the screens. */
	onChange(listener: () => void): () => void;
}

/**
 * What the person has to know or decide.
 * - `refused`: the newer rows refuse the action; its input is kept.
 * - `overwritten`: for information: two phones changed the same field.
 * - `unreadable`: made by a newer app or under a key this phone lacks.
 * - `altered`: not what a phone of this account sealed for that place.
 * - `older`: the server went back to an older version than this phone holds.
 * - `forked`: another content under the version this phone holds.
 * - `missing`: this phone holds it and the server no longer does.
 * For the last five the phone keeps the copy it holds, if any.
 */
export type RecordProblem =
	| "unreadable"
	| "altered"
	| "older"
	| "forked"
	| "missing";
export type Issue =
	| { id: string; kind: "refused"; action: Action; error: Refusal }
	| { id: string; kind: "overwritten"; action: Action; clashes: Clash[] }
	| { id: string; kind: RecordProblem; table?: string; rowId?: string };

/** Fields two phones both changed, as the contract names them. The later change stays. */
export interface Clash {
	kept: "mine" | "theirs";
	mine: Record<string, unknown>;
	theirs: Record<string, unknown>;
}

/** The key-value store, encrypted under the phone's own key and not the account's: it is kept when the account's keys are wiped. A write that did not reach the disk rejects. */
export interface DurableStore {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every key that starts with the prefix, in ascending order. */
	keys(prefix: string): Promise<string[]>;
}

/** Holds what the vault can give again. */
export interface CacheStore {
	/** Every entry whose key starts with the prefix. */
	entries(prefix: string): Promise<[key: string, value: string][]>;
	/** All of the entries or none; null deletes. */
	commit(entries: Iterable<[key: string, value: string | null]>): Promise<void>;
}

/** The account's keys, as the key holder gives them. */
export interface Keys {
	sealWith: RecordKey;
	find(keyId: Uint8Array): Uint8Array | undefined;
	/** `rowIdKey` of the account key. */
	idKey: Uint8Array;
	userId: string;
}

/** What device-sync needs from the host. One host serves one account. */
export interface Host {
	/** A refusal rejects with the problem's `status`, `code` and `data` (an ORPCError); anything without a status counts as no answer. */
	vault: {
		changes(q: { cursor?: string; limit?: number }): Promise<VaultChangesDto>;
		writes(w: VaultWritesDto): Promise<unknown>;
	};
	/** Null while locked: no keys, or the server's key set is not the one this phone holds. Nothing is pulled, sent or dropped then. */
	keys(): Keys | null;
	crypto: Primitives;
	actions: DurableStore;
	cache: CacheStore;
	/** Plain data the server still owns: the person's own User row and shared rows, and rates with an `updatedAt` after `since`. */
	rows: {
		shared(): Promise<FullRow[]>;
		rates(since?: string): Promise<FullRow[]>;
	};
	handlers: Handlers;
	/** An empty database. It marks the budget of a book it is given as needing computing again: those marks are not synced. */
	newDb(): DeviceDb;
	/** The zone the phone is in; an action keeps the one it was made in. */
	timeZone(): string;
	now(): number;
	sleep(ms: number): Promise<void>;
	/** `detail` is a code or a table name, never personal data. */
	warn(what: string, detail?: string): void;
}
