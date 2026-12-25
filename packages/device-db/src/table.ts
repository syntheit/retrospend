import type { Model, Row } from "./model";
import { keyOf } from "./values";

const SEPARATOR = "\u0000";

/** A row's primary key as one text. */
export const pkOf = (m: Model, row: Row): string =>
	m.id.length === 1
		? String(keyOf(row[m.id[0] as string]))
		: m.id.map((f) => String(keyOf(row[f]))).join(SEPARATOR);

/**
 * One table: rows by primary key, with equality indexes made on first use and
 * kept in step. A stored row is never changed in place, a write puts a new one,
 * so a copy of the table shares its rows and "did it change" is `!==`.
 */
export class Table {
	private readonly indexes = new Map<string, Map<unknown, Map<string, Row>>>();

	constructor(
		readonly model: Model,
		readonly rows: Map<string, Row> = new Map(),
		private serial = 0n,
	) {}

	clone(): Table {
		return new Table(this.model, new Map(this.rows), this.serial);
	}

	/** The next number of an autoincrement column. */
	next(): bigint {
		this.serial += 1n;
		return this.serial;
	}

	/** The rows whose `field` is `value`. */
	by(field: string, value: unknown): ReadonlyMap<string, Row> {
		let index = this.indexes.get(field);
		if (!index) {
			index = new Map();
			for (const [key, row] of this.rows) addTo(index, field, key, row);
			this.indexes.set(field, index);
		}
		return index.get(keyOf(value)) ?? NONE;
	}

	put(key: string, row: Row): void {
		this.unindex(key);
		for (const [field, index] of this.indexes) addTo(index, field, key, row);
		this.rows.set(key, row);
		const id = row[this.model.id[0] as string];
		if (typeof id === "bigint" && id > this.serial) this.serial = id;
	}

	drop(key: string): void {
		this.unindex(key);
		this.rows.delete(key);
	}

	private unindex(key: string): void {
		const old = this.rows.get(key);
		if (!old) return;
		for (const [field, index] of this.indexes)
			index.get(keyOf(old[field]))?.delete(key);
	}
}

const NONE: ReadonlyMap<string, Row> = new Map();

function addTo(
	index: Map<unknown, Map<string, Row>>,
	field: string,
	key: string,
	row: Row,
): void {
	const v = keyOf(row[field]);
	const bucket = index.get(v);
	if (bucket) bucket.set(key, row);
	else index.set(v, new Map([[key, row]]));
}
