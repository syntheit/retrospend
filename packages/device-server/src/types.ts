/**
 * The frozen interfaces of docs/roadmap/e2ee-plan-2026-12-24.md that this
 * package provides or takes. packages/device-sync/src/types.ts owns them; until
 * that package is on this branch they are written here, word for word, and this
 * file becomes a re-export of it.
 */

/** One personal write a person (or a background job) asked for. The durable unit. */
export interface Action {
	/** The idempotency key; also the outbox entry key. */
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

export type Outcome =
	| { ok: true; value: unknown }
	| { ok: false; error: { code: string; status: number; data?: unknown } };

/** One personal route run against a device database. */
export interface HandlerCall {
	route: readonly string[];
	input: unknown;
	at: string;
	seed: string;
	userId: string;
	timeZone: string;
}

/** What `run` needs of the device database: the Prisma-shaped client the services get. */
export interface HandlerDb {
	readonly client: unknown;
}

/** Every column, in the inventory's wire form. */
export interface FullRow {
	table: string;
	id: string;
	row: Record<string, unknown>;
}

/** The part of DeviceDb the bundle can give today. */
export interface DeviceRows extends HandlerDb {
	load(rows: Iterable<FullRow>): void;
}

export interface Handlers {
	run(db: HandlerDb, call: HandlerCall): Promise<Outcome>;
}

/** The part of the protected store the local router uses. */
export interface PersonalStore {
	read(call: { route: readonly string[]; input: unknown }): Promise<Outcome>;
	write(action: Action): Promise<Outcome>;
	onChange(listener: () => void): () => void;
}
