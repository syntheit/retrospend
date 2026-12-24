import { Dec } from "@retrospend/domain/precise-decimal";
import { Prisma } from "~prisma";
import json from "./model-schema.json";

export type Row = Record<string, unknown>;
export type Field = {
	type: string;
	values?: string[];
	list?: boolean;
	optional?: boolean;
	default?: { fn?: string; value?: unknown };
	updatedAt?: boolean;
	precision?: number;
	scale?: number;
	date?: boolean;
	max?: number;
};
export type Relation = {
	to: string;
	many: boolean;
	optional: boolean;
	fields: string[] | null;
	refs: string[] | null;
	onDelete: string | null;
	theirs?: string[];
	mine?: string[];
};
export type Model = {
	name: string;
	table: string;
	fields: Record<string, Field>;
	relations: Record<string, Relation>;
	uniques: { name: string; fields: string[] }[];
	id: string[];
};

export const MODELS = json as unknown as Record<string, Model>;
export const modelOf = (name: string): Model => {
	const m = MODELS[name];
	if (!m) throw new Error(`device-db: no model ${name}`);
	return m;
};

export class Unsupported extends Error {
	constructor(what: string) {
		super(`device-db does not support ${what}`);
		this.name = "DeviceDbUnsupported";
	}
}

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

/** A key a Map can hold for a column value. */
export const keyOfValue = (v: unknown): unknown =>
	v instanceof Date
		? v.getTime()
		: v !== null && typeof v === "object"
			? String(v)
			: v;

const SEP = "\u0000";
export const pkOf = (m: Model, row: Row): string =>
	m.id.length === 1
		? String(keyOfValue(row[m.id[0] as string]))
		: m.id.map((f) => String(keyOfValue(row[f]))).join(SEP);

/** One table: rows by primary key, with equality indexes made on first use and kept in step. */
export class Table {
	rows: Map<string, Row>;
	private indexes = new Map<string, Map<unknown, Map<string, Row>>>();
	constructor(
		readonly model: Model,
		rows?: Map<string, Row>,
	) {
		this.rows = rows ?? new Map();
	}
	clone(): Table {
		return new Table(this.model, new Map(this.rows));
	}
	by(field: string, value: unknown): Map<string, Row> | undefined {
		let index = this.indexes.get(field);
		if (!index) {
			index = new Map();
			for (const [k, row] of this.rows) add(index, field, k, row);
			this.indexes.set(field, index);
		}
		return index.get(keyOfValue(value));
	}
	put(key: string, row: Row): void {
		const old = this.rows.get(key);
		for (const [field, index] of this.indexes) {
			if (old) index.get(keyOfValue(old[field]))?.delete(key);
			add(index, field, key, row);
		}
		this.rows.set(key, row);
	}
	drop(key: string): void {
		const old = this.rows.get(key);
		if (!old) return;
		for (const [field, index] of this.indexes)
			index.get(keyOfValue(old[field]))?.delete(key);
		this.rows.delete(key);
	}
}

function add(
	index: Map<unknown, Map<string, Row>>,
	field: string,
	key: string,
	row: Row,
) {
	const v = keyOfValue(row[field]);
	let bucket = index.get(v);
	if (!bucket) {
		bucket = new Map();
		index.set(v, bucket);
	}
	bucket.set(key, row);
}

/** jsonb keeps object keys by length, then bytes. */
function jsonb(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(jsonb);
	if (v && typeof v === "object")
		return Object.fromEntries(
			Object.entries(v)
				.sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
				.map(([k, x]) => [k, jsonb(x)]),
		);
	return v;
}

const DAY = 86_400_000;

/** `v` as the column stores it (what a write keeps and a filter compares with). */
export function coerce(
	m: Model,
	name: string,
	f: Field,
	v: unknown,
	store: boolean,
): unknown {
	if (v === null) return null;
	if (f.list) return Array.isArray(v) ? [...v] : bad(m, name, v);
	switch (f.type) {
		case "Decimal": {
			const d = new Dec(String(v));
			if (!store || f.scale === undefined) return new Prisma.Decimal(d.toFixed());
			const r = d.toDecimalPlaces(f.scale, Dec.ROUND_HALF_UP);
			if (r.abs().gte(new Dec(10).pow((f.precision as number) - f.scale)))
				throw known("P2020", "Value out of range for the type", {
					modelName: m.name,
				});
			return new Prisma.Decimal(r.toFixed());
		}
		case "DateTime": {
			const d =
				v instanceof Date
					? v
					: typeof v === "string"
						? new Date(v)
						: bad(m, name, v);
			if (Number.isNaN(d.getTime())) return bad(m, name, v);
			return f.date && store
				? new Date(Math.floor(d.getTime() / DAY) * DAY)
				: d;
		}
		case "BigInt":
			return BigInt(v as number);
		case "Json":
			if (v === Prisma.DbNull) return null;
			if (v === Prisma.JsonNull || v === Prisma.AnyNull)
				throw new Unsupported(`JsonNull in ${m.name}.${name}`);
			return jsonb(JSON.parse(JSON.stringify(v)));
		case "Int":
		case "Float":
			return typeof v === "number" ? v : bad(m, name, v);
		case "Boolean":
			return typeof v === "boolean" ? v : bad(m, name, v);
		case "Unsupported":
			return v;
		default:
			if (typeof v !== "string") return bad(m, name, v);
			if (store && f.max !== undefined && [...v].length > f.max)
				throw known("P2000", "The provided value is too long", {
					modelName: m.name,
					column_name: name,
				});
			return v;
	}
}
function bad(m: Model, name: string, v: unknown): never {
	throw new Prisma.PrismaClientValidationError(
		`Invalid value for ${m.name}.${name}: ${typeof v}`,
		{ clientVersion: "device" },
	);
}

/** Order of two non-null column values, as Postgres orders them (text by byte, collation C). */
export function compare(a: unknown, b: unknown): number {
	if (a instanceof Date) return a.getTime() - (b as Date).getTime();
	if (a instanceof Prisma.Decimal) return a.cmp(b as Prisma.Decimal);
	if (typeof a === "boolean") return Number(a) - Number(b);
	return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0;
}
