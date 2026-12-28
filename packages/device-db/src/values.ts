/**
 * Column values: how a write stores one, how two compare and sort, and the
 * wire form of a row (inventory row-wire.ts, which owns it for sealed tables).
 */
import {
	isRecordModel,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import {
	toWireRow,
	type WireRow,
	type WireValue,
} from "@retrospend/api-contract/protection-rows";
import { Dec } from "@retrospend/domain/precise-decimal";
import { Prisma } from "~prisma";
import {
	type Field,
	invalid,
	known,
	type Model,
	type Row,
	Unsupported,
} from "./model";

/** A JSON column holding JSON's own null, which is not the column's NULL. Reads give both as null. */
export const JSON_NULL = Object.freeze({ json: null });

const DAY = 86_400_000;

/** jsonb keeps object keys by length, then bytes; a digest of a row depends on it. */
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

const isDate = (v: unknown): v is Date => v instanceof Date;

function decimalOf(m: Model, f: Field, v: unknown, store: boolean) {
	const exact = new Dec(String(v));
	if (!store || f.scale === undefined)
		return new Prisma.Decimal(exact.toFixed());
	// numeric(p, s) rounds half away from zero, then refuses what does not fit.
	const kept = exact.toDecimalPlaces(f.scale, Dec.ROUND_HALF_UP);
	if (kept.abs().gte(new Dec(10).pow((f.precision as number) - f.scale)))
		throw known("P2020", "Value out of range for the type", {
			modelName: m.name,
		});
	return new Prisma.Decimal(kept.toFixed());
}

function dateOf(f: Field, v: unknown, store: boolean): Date | null {
	if (!isDate(v) && typeof v !== "string") return null;
	const at = new Date(v);
	if (Number.isNaN(at.getTime())) return null;
	return f.date && store ? new Date(Math.floor(at.getTime() / DAY) * DAY) : at;
}

function textOf(m: Model, name: string, f: Field, v: unknown, store: boolean) {
	if (typeof v !== "string") return null;
	if (f.values && !f.values.includes(v)) return null;
	if (store && f.max !== undefined && [...v].length > f.max)
		throw known("P2000", "The provided value is too long for the column", {
			modelName: m.name,
			column_name: name,
		});
	return v;
}

function jsonOf(v: unknown): unknown {
	if (v === Prisma.DbNull) return null;
	if (v === Prisma.JsonNull) return JSON_NULL;
	if (v === Prisma.AnyNull) throw new Unsupported("a write of AnyNull");
	return jsonb(JSON.parse(JSON.stringify(v)));
}

/** `v` as the column keeps it (`store`), or as a filter compares it. */
export function coerce(
	m: Model,
	name: string,
	f: Field,
	v: unknown,
	store: boolean,
): unknown {
	if (v === null) return null;
	const one = (x: unknown): unknown => {
		switch (f.type) {
			case "Decimal":
				return decimalOf(m, f, x, store);
			case "DateTime":
				return dateOf(f, x, store);
			case "BigInt":
				return BigInt(x as number | string | bigint);
			case "Json":
				return jsonOf(x);
			case "Int":
				return Number.isInteger(x) ? x : null;
			case "Float":
				return typeof x === "number" ? x : null;
			case "Boolean":
				return typeof x === "boolean" ? x : null;
			case "String":
			case "Enum":
				return textOf(m, name, f, x, store);
			default:
				throw new Unsupported(`the column type ${f.type}`);
		}
	};
	const out = f.list && Array.isArray(v) ? v.map(one) : f.list ? null : one(v);
	const refused =
		f.list && Array.isArray(out)
			? out.includes(null)
			: out === null && v !== Prisma.DbNull;
	// Never the value: it may be an amount or a title.
	if (refused) throw invalid(`Invalid value for ${m.name}.${name}`);
	return out;
}

/** A value a Map can key on, equal for equal column values. */
export function keyOf(v: unknown): unknown {
	if (isDate(v)) return v.getTime();
	if (v === null || typeof v !== "object") return v;
	// A JSON value or a list has no text of its own: any two would be equal.
	return v instanceof Prisma.Decimal ? String(v) : JSON.stringify(v);
}

/** Order of two non-null values as Postgres sorts them; text by its bytes (collation C, as text-order.ts). */
export function compare(a: unknown, b: unknown): number {
	if (isDate(a)) return a.getTime() - (b as Date).getTime();
	if (a instanceof Prisma.Decimal) return a.cmp(b as Prisma.Decimal);
	if (typeof a === "string") return compareText(a, b as string);
	const [x, y] = [a, b] as [number, number];
	return x < y ? -1 : x > y ? 1 : 0;
}

/** By code point, which is UTF-8 byte order; `<` compares UTF-16 units, wrong past U+FFFF. */
function compareText(a: string, b: string): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		const x = a.charCodeAt(i);
		const y = b.charCodeAt(i);
		if (x === y) continue;
		const wide = (c: number) => c >= 0xd800 && c <= 0xdfff;
		return wide(x) !== wide(y) ? (wide(x) ? 1 : -1) : x - y;
	}
	return a.length - b.length;
}

/** A stored value as a query answers it: the caller's own copy. */
export function outOf(f: Field, v: unknown): unknown {
	if (v === JSON_NULL) return null;
	if (isDate(v)) return new Date(v);
	if (v === null || typeof v !== "object") return v;
	if (f.list) return [...(v as unknown[])];
	return f.type === "Json" ? JSON.parse(JSON.stringify(v)) : v;
}

function plainWire(f: Field, v: unknown): WireValue {
	if (v === null || v === JSON_NULL) return null;
	if (isDate(v)) return v.toISOString();
	if (v instanceof Prisma.Decimal) return v.toFixed();
	if (typeof v === "bigint") return v.toString();
	return outOf(f, v) as WireValue;
}

/**
 * A stored row in the wire form a record seals: every column, in the
 * inventory's words for a sealed table, the same form for the others.
 */
export function wireOf(m: Model, row: Row): WireRow {
	const open = Object.fromEntries(
		Object.entries(m.fields).map(([k, f]) => [k, plainWire(f, row[k])]),
	);
	return isRecordModel(m.name) && Object.hasOwn(SEALED_TABLES, m.name)
		? toWireRow(m.name, open)
		: open;
}

/** Columns a sealed record leaves out because they are made again (the category name index). */
const rebuiltOf = (m: Model): Readonly<Record<string, string>> =>
	(SEALED_TABLES as Record<string, { rebuilt?: Record<string, string> }>)[
		m.name
	]?.rebuilt ?? {};

/**
 * A wire row as the tables keep it. Every column must be there: a missing one
 * would be kept as empty and sealed back over the real value.
 */
export function storedOf(m: Model, wire: Readonly<Row>): Row {
	const row: Row = {};
	const rebuilt = rebuiltOf(m);
	for (const [name, f] of Object.entries(m.fields)) {
		const v = wire[name];
		if (v === undefined) {
			if (!Object.hasOwn(rebuilt, name))
				throw new Error(`A ${m.name} row has no ${name}`);
			row[name] = null;
		} else if (v === null) {
			if (!f.optional && f.type !== "Json")
				throw new Error(`A ${m.name} row has an empty ${name}`);
			row[name] = f.optional ? null : JSON_NULL;
		} else row[name] = coerce(m, name, f, v, false);
	}
	return row;
}
