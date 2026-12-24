/**
 * One view of the tables: the shared one, or a transaction's. A table is
 * copied on its first write in a view, so no other view sees the write before
 * a commit, and dropping the view undoes it.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { Dec } from "@retrospend/domain/precise-decimal";
import { cuidOf } from "~/server/crypto/row-id";
import { check, uniqueKeysOf } from "./constraints";
import {
	compile,
	listOf,
	matching,
	related,
	type State,
	select,
	type Where,
} from "./filter";
import {
	type Field,
	type ForeignKey,
	invalid,
	KEYS_TO,
	known,
	type Model,
	modelOf,
	notFound,
	type Relation,
	type Row,
	Unsupported,
} from "./model";
import type { Args } from "./read";
import { pkOf, type Table } from "./table";
import { afterStatement, beforeUpdate, type Change } from "./triggers";
import { coerce, keyOf } from "./values";

/** How many row ids were made: they sort in the order of their rows. */
let made = 0;

/** Starts the count over, so a run made again from the same time and seed makes the same ids. */
export function restartIds(): void {
	made = 0;
}

const Exact = Dec.clone({ precision: 200 });

/** What an update gives a column: a value, or an operation on the old one. */
function updated(f: Field, old: unknown, v: unknown): unknown {
	const isOperation =
		v !== null &&
		typeof v === "object" &&
		Object.getPrototypeOf(v) === Object.prototype &&
		f.type !== "Json";
	if (!isOperation) return v;
	const [op, ...more] = Object.entries(v).filter(([, x]) => x !== undefined);
	if (!op || more.length)
		throw new Unsupported("an update with no one operation");
	const [name, by] = op;
	if (name === "set") return by;
	if (name !== "increment" && name !== "decrement" && name !== "multiply")
		throw new Unsupported(`the update ${name}`);
	if (old === null) return null;
	const a = new Exact(String(old));
	const b = String(by);
	const r =
		name === "increment"
			? a.plus(b)
			: name === "decrement"
				? a.minus(b)
				: a.mul(b);
	if (f.type === "Decimal") return r;
	return f.type === "BigInt" ? BigInt(r.toFixed()) : r.toNumber();
}

export class View {
	private readonly owned = new Set<string>();
	private journal:
		| { table: string; key: string; old: Row | undefined }[]
		| null = null;
	private changes: Change[] = [];
	/** When it began: Postgres' CURRENT_TIMESTAMP is the transaction's start. */
	readonly startedAt = new Date();

	constructor(readonly state: State) {}

	table(name: string): Table {
		return this.state[modelOf(name).name] as Table;
	}

	/** Takes the tables as they are; the answer puts them back. */
	savepoint(): () => void {
		const kept = { ...this.state };
		this.owned.clear();
		return () => {
			this.owned.clear();
			Object.assign(this.state, kept);
		};
	}

	private writable(name: string): Table {
		if (!this.owned.has(name)) {
			this.state[name] = this.table(name).clone();
			this.owned.add(name);
		}
		return this.table(name);
	}

	/** One statement: its triggers run at the end, and a failure leaves nothing. */
	statement<T>(run: () => T): T {
		if (this.journal) return run();
		this.journal = [];
		this.changes = [];
		try {
			const out = run();
			// What a trigger writes can run more triggers.
			while (this.changes.length) {
				const fired = this.changes;
				this.changes = [];
				afterStatement(this, fired);
			}
			return out;
		} catch (error) {
			for (const { table, key, old } of this.journal.reverse())
				if (old) this.table(table).put(key, old);
				else this.table(table).drop(key);
			throw error;
		} finally {
			this.journal = null;
		}
	}

	private set(m: Model, key: string, next: Row | undefined): void {
		const t = this.writable(m.name);
		const old = t.rows.get(key);
		this.journal?.push({ table: m.name, key, old });
		if (next) t.put(key, next);
		else t.drop(key);
		this.changes.push({ model: m.name, old: old ?? null, next: next ?? null });
	}

	/** Refuses a row that repeats a unique key. `self` is the row's own key on an update. */
	private assertUnique(m: Model, row: Row, self: string | null): void {
		const t = this.table(m.name);
		for (const u of uniqueKeysOf(m, row)) {
			if (u.fields.some((f) => row[f] === null)) continue;
			const [first] = u.fields as [string];
			const taken = [...t.by(first, row[first])].some(
				([key, other]) =>
					key !== self &&
					(u.covers?.(other) ?? true) &&
					u.fields.every((f) => keyOf(other[f]) === keyOf(row[f])),
			);
			if (taken)
				throw known("P2002", `Unique constraint failed on ${u.name}`, {
					modelName: m.name,
					target: u.fields,
				});
		}
	}

	private assertParents(m: Model, row: Row, moved?: ReadonlySet<string>): void {
		for (const key of m.keys) {
			if (moved && !key.fields.some((f) => moved.has(f))) continue;
			if (key.fields.some((f) => row[f] === null)) continue;
			if (!matching(this.table(key.to), key.refs, key.fields, row).length)
				throw foreignKeyError(m, key);
		}
	}

	private defaultOf(m: Model, name: string, f: Field): unknown {
		const now = () => coerce(m, name, f, new Date(), true);
		if (f.updatedAt) return now();
		switch (f.default?.fn) {
			case "now":
				return now();
			case "autoincrement":
				return this.writable(m.name).next();
			case "uuid":
				return randomUUID();
			case "cuid":
				return cuidOf(Date.now(), made++, randomBytes(8));
		}
		if (f.default) return coerce(m, name, f, f.default.value, true);
		if (f.optional) return null;
		if (f.list) return [];
		throw invalid(`${m.name}.${name} is missing`);
	}

	/** Inserts a row; null when `skipDuplicates` met one that is there. */
	insert(m: Model, data: Args, skipDuplicates = false): Row | null {
		const row: Row = {};
		const named = { ...data, ...this.links(m, data) };
		for (const [name, f] of Object.entries(m.fields)) {
			const given = named[name];
			row[name] =
				given === undefined
					? this.defaultOf(m, name, f)
					: coerce(m, name, f, given, true);
			if (row[name] === null && !f.optional)
				throw invalid(`${m.name}.${name} must not be null`);
		}
		check(m, row);
		try {
			this.assertUnique(m, row, null);
		} catch (error) {
			if (skipDuplicates) return null;
			throw error;
		}
		this.assertParents(m, row);
		this.set(m, pkOf(m, row), row);
		this.children(m, row, data);
		return row;
	}

	/** An update Prisma would send: one that names no column of the row's own is no statement, so nothing stamps it. */
	update(m: Model, old: Row, data: Args): Row {
		const next: Row = { ...old };
		const named = { ...data, ...this.links(m, data) };
		if (Object.keys(m.fields).every((name) => named[name] === undefined)) {
			this.children(m, old, data);
			return old;
		}
		for (const [name, f] of Object.entries(m.fields)) {
			const v = named[name];
			if (v !== undefined)
				next[name] = coerce(m, name, f, updated(f, old[name], v), true);
			else if (f.updatedAt) next[name] = new Date();
			if (next[name] === null && !f.optional)
				throw invalid(`${m.name}.${name} must not be null`);
		}
		const kept = beforeUpdate(m, old, next, "stamped");
		this.replace(m, old, kept);
		this.children(m, kept, data);
		return kept;
	}

	/** Puts `next` over `old` with the checks of an update; the columns are already stored values. */
	replace(m: Model, old: Row, next: Row): void {
		const key = pkOf(m, old);
		if (pkOf(m, next) !== key)
			throw new Unsupported(`a new primary key on ${m.name}`);
		const moved = new Set(
			Object.keys(m.fields).filter((f) => keyOf(next[f]) !== keyOf(old[f])),
		);
		check(m, next);
		this.assertUnique(m, next, key);
		this.assertParents(m, next, moved);
		this.set(m, key, next);
	}

	private relationWrites(m: Model, data: Args): [Relation, string, unknown][] {
		return Object.entries(data)
			.filter(([name, write]) => write !== undefined && !m.fields[name])
			.flatMap(([name, write]) => {
				const rel = m.relations[name];
				if (!rel) throw new Unsupported(`the column ${m.name}.${name}`);
				return Object.entries(write as Args)
					.filter(([, arg]) => arg !== undefined)
					.map(([op, arg]): [Relation, string, unknown] => [rel, op, arg]);
			});
	}

	/** The row's own keys that `data` gives as `{ connect }`. */
	private links(m: Model, data: Args): Row {
		const out: Row = {};
		for (const [rel, op, arg] of this.relationWrites(m, data)) {
			if (!rel.owns) continue;
			if (op !== "connect")
				throw new Unsupported(`a nested ${op} of ${rel.to}`);
			const to = modelOf(rel.to);
			const parent = this.one(to, arg as Where);
			if (!parent) throw notFound(to);
			rel.mine.forEach((f, i) => {
				out[f] = parent[rel.theirs[i] as string];
			});
		}
		return out;
	}

	/** The rows `data` writes under this one, once it is in. */
	private children(m: Model, row: Row, data: Args): void {
		for (const [rel, op, arg] of this.relationWrites(m, data)) {
			if (rel.owns) continue;
			const to = modelOf(rel.to);
			const own = Object.fromEntries(
				rel.theirs.map((f, i) => [f, row[rel.mine[i] as string]]),
			);
			if (op === "create" || op === "createMany") {
				const list = op === "create" ? arg : (arg as Args).data;
				for (const child of listOf<Args>(list as Args | Args[]))
					this.insert(to, { ...child, ...own });
			} else if (op === "deleteMany") {
				for (const w of listOf<Where>(arg as Where | Where[])) {
					const t = compile(to, w);
					const kids = related(this.state, rel, row);
					this.remove(
						to,
						kids.filter((r) => t(r, this.state) === true),
					);
				}
			} else throw new Unsupported(`a nested ${op} of ${rel.to}`);
		}
	}

	/** Deletes rows and does what the foreign keys that name them say. */
	remove(m: Model, rows: readonly Row[]): void {
		const held: (() => void)[] = [];
		this.removeInto(m, rows, held);
		// RESTRICT and NO ACTION look when the statement ends: a cascade may have taken the row.
		for (const assertGone of held) assertGone();
	}

	private removeInto(m: Model, rows: readonly Row[], held: (() => void)[]) {
		for (const row of rows) {
			const key = pkOf(m, row);
			if (!this.table(m.name).rows.has(key)) continue;
			this.set(m, key, undefined);
			for (const { from, key: fk } of KEYS_TO.get(m.name) ?? []) {
				const kids = () =>
					matching(this.table(from.name), fk.fields, fk.refs, row);
				if (fk.onDelete === "Cascade") this.removeInto(from, kids(), held);
				else if (fk.onDelete === "SetNull")
					for (const kid of kids()) {
						const nulled = {
							...kid,
							...Object.fromEntries(fk.fields.map((f) => [f, null])),
						};
						this.set(
							from,
							pkOf(from, kid),
							beforeUpdate(from, kid, nulled, "unstamped"),
						);
					}
				else
					held.push(() => {
						if (kids().length) throw foreignKeyError(from, fk);
					});
			}
		}
	}

	one(m: Model, where: Where): Row | undefined {
		return select(this.state, m, where)[0];
	}
}

const foreignKeyError = (m: Model, key: ForeignKey) =>
	known("P2003", `Foreign key constraint violated on ${m.name}`, {
		modelName: m.name,
		field_name: key.fields.join(),
	});
