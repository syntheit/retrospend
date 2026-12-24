/** The tables a device holds, as model-schema.json lists them (scripts/gen-schema.ts). */
import { Prisma } from "~prisma";
import json from "./model-schema.json";

export type OnDelete = "Cascade" | "SetNull" | "Restrict" | "NoAction";

export interface Field {
	/** A Prisma scalar, or `Enum`. */
	type: string;
	/** An enum's values in the order Postgres sorts them. */
	values?: string[];
	list?: boolean;
	optional?: boolean;
	default?: {
		fn?: "now" | "cuid" | "uuid" | "autoincrement";
		value?: unknown;
	};
	updatedAt?: boolean;
	precision?: number;
	scale?: number;
	/** A day with no time (`@db.Date`). */
	date?: boolean;
	/** The most characters (`@db.VarChar`). */
	max?: number;
}

export interface Relation {
	to: string;
	many: boolean;
	optional: boolean;
	/** Whether this side holds the foreign key. */
	owns: boolean;
	/** This row's columns, and the ones of `to` they equal. */
	mine: string[];
	theirs: string[];
}

export interface ForeignKey {
	fields: string[];
	to: string;
	refs: string[];
	onDelete: OnDelete;
}

export interface Model {
	name: string;
	table: string;
	id: string[];
	fields: Record<string, Field>;
	relations: Record<string, Relation>;
	/** The primary key and every unique key, by the name a `where` uses. */
	uniques: { name: string; fields: string[] }[];
	keys: ForeignKey[];
}

export type Row = Record<string, unknown>;

export const MODELS = json as unknown as Readonly<Record<string, Model>>;

export function modelOf(name: string): Model {
	const m = MODELS[name];
	if (!m) throw new Unsupported(`the table ${name}`);
	return m;
}

/** The foreign keys that name a model, with the model each is on. */
export const KEYS_TO: ReadonlyMap<string, { from: Model; key: ForeignKey }[]> =
	(() => {
		const out = new Map<string, { from: Model; key: ForeignKey }[]>();
		for (const from of Object.values(MODELS))
			for (const key of from.keys)
				out.set(key.to, [...(out.get(key.to) ?? []), { from, key }]);
		return out;
	})();

/** A query the memory client has no answer for: it throws, it never guesses. */
export class Unsupported extends Error {
	constructor(what: string) {
		super(`device-db does not support ${what}`);
		this.name = "DeviceDbUnsupported";
	}
}

/** The error Prisma throws for a known database refusal. */
export function known(
	code: string,
	message: string,
	meta: Record<string, unknown>,
): Error {
	return new Prisma.PrismaClientKnownRequestError(message, {
		code,
		clientVersion: "device",
		meta,
	});
}

export const invalid = (message: string): Error =>
	new Prisma.PrismaClientValidationError(message, { clientVersion: "device" });

export const notFound = (m: Model): Error =>
	known(
		"P2025",
		"An operation failed because it depends on one or more records that were required but not found.",
		{ modelName: m.name },
	);
