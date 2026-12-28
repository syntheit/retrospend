/**
 * The wire form of one sealed row: what the export route sends, what the phone
 * seals and sends back, and what both sides digest (crypto row-digest.ts). One
 * value has one form, so the same row prints the same bytes on the server and
 * on the phone:
 * - a decimal is plain text with no exponent and no trailing zeros ("12.5");
 * - a time or a day is an ISO instant in UTC with milliseconds;
 * - a big integer is its digits; an enum is its name; JSON is itself.
 * A value the column could not hold (more decimals than its scale, a number
 * where a decimal is text) throws instead of being rounded: it would come back
 * from the database as a different value.
 */
import {
	type ColumnType,
	type RecordModel,
	recordSpec,
	SEALED_TABLES,
	type SealedTable,
} from "./inventory";

export type WireValue =
	| null
	| boolean
	| number
	| string
	| WireValue[]
	| { [key: string]: WireValue };

export type WireRow = { [column: string]: WireValue };

/** The payload of a sealed record. */
export interface WireRecord {
	table: RecordModel;
	row: WireRow;
}

/** The type without its `?`, and whether it had one. */
function parseType(type: ColumnType): { base: string; nullable: boolean } {
	return type.endsWith("?")
		? { base: type.slice(0, -1), nullable: true }
		: { base: type, nullable: false };
}

/** Never carries the value: an amount or a title must not reach a log. */
export class WireValueError extends Error {
	constructor(readonly column: string) {
		super(`A value of ${column} does not fit its column`);
		this.name = "WireValueError";
	}
}

const DECIMAL_TEXT = /^(-?)0*(\d+?)(?:\.(\d*?)0*)?$/;

/** "12.500" to "12.5", or null for a text that is no plain decimal or has too many places. */
function decimalText(text: string, scale: number): string | null {
	const match = DECIMAL_TEXT.exec(text);
	if (!match) return null;
	const [, sign = "", whole = "0", places = ""] = match;
	if (places.length > scale) return null;
	const digits = places ? `${whole}.${places}` : whole;
	return digits === "0" ? "0" : `${sign}${digits}`;
}

function isoText(value: unknown): string | null {
	if (!(value instanceof Date) && typeof value !== "string") return null;
	const at = new Date(value);
	return Number.isNaN(at.getTime()) ? null : at.toISOString();
}

/** A decimal.js value, whichever copy of the library made it. */
const hasToFixed = (value: unknown): value is { toFixed(): string } =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as { toFixed?: unknown }).toFixed === "function";

function wireValue(base: string, value: unknown): WireValue | null {
	const scale = /^Decimal\(\d+,(\d+)\)$/.exec(base)?.[1];
	if (scale !== undefined) {
		const text = hasToFixed(value) ? value.toFixed() : value;
		return typeof text === "string" ? decimalText(text, Number(scale)) : null;
	}
	switch (base) {
		case "String":
			return typeof value === "string" ? value : null;
		case "Base64":
			return typeof value === "string" &&
				value.length % 4 === 0 &&
				/^[A-Za-z0-9+/]+={0,2}$/.test(value)
				? value
				: null;
		case "Boolean":
			return typeof value === "boolean" ? value : null;
		case "Int":
			return Number.isInteger(value) ? (value as number) : null;
		case "BigInt":
			return typeof value === "bigint" ||
				(typeof value === "string" && /^(0|-?[1-9]\d*)$/.test(value))
				? value.toString()
				: null;
		case "DateTime":
			return isoText(value);
		case "Date": {
			const text = isoText(value);
			return text?.endsWith("T00:00:00.000Z") ? text : null;
		}
		case "String[]":
			return Array.isArray(value) && value.every((v) => typeof v === "string")
				? [...value]
				: null;
		case "Json":
			return JSON.parse(JSON.stringify(value)) as WireValue;
		default:
			throw new Error(`Unknown column type ${base}`);
	}
}

/**
 * The wire form of the named columns of a stored row, or of one already in
 * wire form (it comes out the same). A column that was not read throws, so it
 * is never sent or sealed as empty.
 */
export function wireColumns(
	model: string,
	columns: Readonly<Record<string, ColumnType>>,
	row: Readonly<Record<string, unknown>>,
): WireRow {
	const out: WireRow = {};
	for (const [column, type] of Object.entries(columns)) {
		const { base, nullable } = parseType(type);
		const value = row[column];
		if (value === null && nullable) {
			out[column] = null;
			continue;
		}
		const wire =
			value === null || value === undefined ? null : wireValue(base, value);
		if (wire === null) throw new WireValueError(`${model}.${column}`);
		out[column] = wire;
	}
	return out;
}

/** The wire form of a whole sealed row: every column of the model's record. */
export const toWireRow = (
	model: RecordModel,
	row: Readonly<Record<string, unknown>>,
): WireRow => wireColumns(model, recordSpec(model).columns, row);

/**
 * A wire row as a database client takes it: times as `Date`, big integers as
 * `bigint`, decimals as their text. Only the model's own columns come out.
 */
export function fromWireRow(
	model: RecordModel,
	row: WireRow,
): Record<string, unknown> {
	const checked = toWireRow(model, row);
	return Object.fromEntries(
		Object.entries(recordSpec(model).columns).map(([column, type]) => {
			const value = checked[column] as WireValue;
			const { base } = parseType(type);
			if (value === null) return [column, null];
			if (base === "DateTime" || base === "Date")
				return [column, new Date(value as string)];
			if (base === "BigInt") return [column, BigInt(value as string)];
			return [column, value];
		}),
	);
}

const TABLES: Readonly<Record<string, SealedTable>> = SEALED_TABLES;

/**
 * An opened record with the columns that are younger than the app that sealed
 * it. Everything that takes a row out of the vault goes through it: without
 * them the row could not be read, and would not be the server's row either.
 */
export function completeRecord(record: WireRecord): WireRecord {
	const added = TABLES[record.table]?.added ?? {};
	return Object.keys(added).every((c) => Object.hasOwn(record.row, c))
		? record
		: { ...record, row: { ...added, ...record.row } };
}

/** The parts that name a record: its model, then its primary key. */
export function recordKey(record: WireRecord): string[] {
	return [
		record.table,
		...recordSpec(record.table).key.map((column) => {
			const value = record.row[column];
			if (typeof value !== "string" || value === "")
				throw new WireValueError(`${record.table}.${column}`);
			return value;
		}),
	];
}
