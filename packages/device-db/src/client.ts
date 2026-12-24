import { Dec } from "@retrospend/domain/precise-decimal";
import { Prisma } from "~prisma";
import { compile, related, type State, select } from "./filter";
import { runRaw } from "./raw";
import { aggregate, groupBy, page, project } from "./read";
import {
	coerce,
	type Field,
	known,
	MODELS,
	type Model,
	modelOf,
	pkOf,
	type Relation,
	type Row,
	Table,
	Unsupported,
} from "./table";
import { afterStatement, beforeUpdate, type Change } from "./triggers";

type Args = Record<string, unknown>;

/** A text id in cuid's order: time, a counter, then random, so ids sort as rows were made. */
let made = 0;
/** Starts the counter over, so a run made again from the same seed makes the same ids (device-server's run). */
export function restartIds(): void {
	made = 0;
}
export function newId(): string {
	const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
	const at = Date.now().toString(36).slice(-8).padStart(8, "0");
	const n = (made++ % 1679616).toString(36).padStart(4, "0");
	return `c${at}${n}${[...bytes].map((b) => (b % 36).toString(36)).join("")}`;
}
let serial = 0n;

/**
 * One view of the tables: the committed one, or a transaction's. A table is
 * copied on its first write in a view, so other views never see it before the
 * commit and a rollback only drops the copy.
 */
export class View {
	private owned = new Set<string>();
	private journal: { table: string; key: string; old: Row | undefined }[] | null =
		null;
	private changes: Change[] = [];
	constructor(readonly state: State) {}

	savepoint(): State {
		this.owned.clear();
		return { ...this.state };
	}
	restore(to: State): void {
		this.owned.clear();
		Object.assign(this.state, to);
	}
	tablesWritten(): string[] {
		return [...this.owned];
	}
	private writable(name: string): Table {
		if (!this.owned.has(name)) {
			this.state[name] = (this.state[name] as Table).clone();
			this.owned.add(name);
		}
		return this.state[name] as Table;
	}

	/** One statement: its triggers fire at the end, and a failure leaves nothing. */
	statement<T>(run: () => T): T {
		if (this.journal) return run();
		this.journal = [];
		this.changes = [];
		try {
			const out = run();
			// A trigger's own writes can fire more triggers.
			while (this.changes.length) {
				const fired = this.changes;
				this.changes = [];
				afterStatement(this, fired);
			}
			return out;
		} catch (error) {
			for (const j of this.journal.reverse()) {
				const t = this.state[j.table] as Table;
				if (j.old) t.put(j.key, j.old);
				else t.drop(j.key);
			}
			throw error;
		} finally {
			this.journal = null;
		}
	}

	private set(m: Model, key: string, old: Row | undefined, next: Row | undefined) {
		const t = this.writable(m.name);
		this.journal?.push({ table: m.name, key, old });
		if (next) t.put(key, next);
		else t.drop(key);
		this.changes.push({ model: m.name, old: old ?? null, next: next ?? null });
	}

	private unique(m: Model, row: Row, self: string | null, only?: Set<string>) {
		const t = this.state[m.name] as Table;
		for (const u of m.uniques) {
			if (only && !u.fields.some((f) => only.has(f))) continue;
			if (u.fields.some((f) => row[f] === null)) continue;
			const isId = u.fields.join() === m.id.join();
			const hit = isId
				? t.rows.has(pkOf(m, row)) && pkOf(m, row) !== self
				: [...(t.by(u.fields[0] as string, row[u.fields[0] as string]) ?? [])].some(
						([k, r]) =>
							k !== self &&
							u.fields.every((f) => String(r[f]) === String(row[f])),
					);
			if (hit)
				throw known("P2002", `Unique constraint failed on ${u.name}`, {
					modelName: m.name,
					target: u.fields,
				});
		}
	}

	private parents(m: Model, row: Row, only?: Set<string>) {
		for (const [name, rel] of Object.entries(m.relations)) {
			if (!rel.fields || (only && !rel.fields.some((f) => only.has(f)))) continue;
			if (rel.fields.some((f) => row[f] === null)) continue;
			if (!related(this.state, rel, row).length)
				throw known("P2003", `Foreign key constraint violated: ${m.name}.${name}`, {
					modelName: m.name,
					field_name: rel.fields.join(),
				});
		}
	}

	insert(m: Model, data: Args, skipDuplicates = false): Row | null {
		const row: Row = {};
		const now = new Date();
		for (const [name, f] of Object.entries(m.fields)) {
			const given = data[name];
			if (given !== undefined) row[name] = coerce(m, name, f, given, true);
			else row[name] = defaultOf(m, name, f, now);
		}
		const later: (() => void)[] = [];
		for (const [name, v] of Object.entries(data)) {
			if (v === undefined || m.fields[name]) continue;
			const rel = m.relations[name];
			if (!rel) throw new Unsupported(`data ${m.name}.${name}`);
			this.nested(m, rel, name, row, v as Args, later);
		}
		if (skipDuplicates) {
			try {
				this.unique(m, row, null);
			} catch {
				return null;
			}
		} else this.unique(m, row, null);
		this.parents(m, row);
		this.set(m, pkOf(m, row), undefined, row);
		for (const run of later) run();
		return row;
	}

	private nested(m: Model, rel: Relation, name: string, row: Row, v: Args, later: (() => void)[]) {
		for (const [op, arg] of Object.entries(v)) {
			if (arg === undefined) continue;
			const to = modelOf(rel.to);
			if (!rel.many && rel.fields && op === "connect") {
				const parent = this.one(to, arg as Args);
				if (!parent) throw notFound(to);
				rel.fields.forEach((f, i) => {
					row[f] = parent[(rel.refs as string[])[i] as string];
				});
			} else if (!rel.many && rel.fields && op === "disconnect") {
				for (const f of rel.fields) row[f] = null;
			} else if (rel.theirs && (op === "create" || op === "createMany")) {
				const list = op === "create" ? arg : (arg as Args).data;
				later.push(() => {
					for (const child of Array.isArray(list) ? list : [list])
						this.insert(to, {
							...child,
							...Object.fromEntries(
								(rel.theirs as string[]).map((f, i) => [f, row[(rel.mine as string[])[i] as string]]),
							),
						});
				});
			} else if (rel.theirs && op === "deleteMany") {
				later.push(() => {
					for (const w of Array.isArray(arg) ? arg : [arg]) {
						const t = compile(to, w as Args);
						this.remove(to, related(this.state, rel, row).filter((r) => t(r, this.state) === true));
					}
				});
			} else throw new Unsupported(`nested ${op} on ${m.name}.${name}`);
		}
	}

	update(m: Model, old: Row, data: Args): Row {
		let next: Row = { ...old };
		const later: (() => void)[] = [];
		for (const [name, v] of Object.entries(data)) {
			if (v === undefined) continue;
			const f = m.fields[name];
			if (f) {
				next[name] = coerce(m, name, f, changed(f, old[name], v), true);
				if (next[name] === null && !f.optional)
					throw new Prisma.PrismaClientValidationError(`${m.name}.${name} must not be null`, { clientVersion: "device" });
				continue;
			}
			const rel = m.relations[name];
			if (!rel) throw new Unsupported(`data ${m.name}.${name}`);
			this.nested(m, rel, name, next, v as Args, later);
		}
		for (const [name, f] of Object.entries(m.fields))
			if (f.updatedAt && data[name] === undefined) next[name] = new Date();
		next = beforeUpdate(m.name, old, next);
		const moved = new Set(Object.keys(m.fields).filter((f) => next[f] !== old[f]));
		const key = pkOf(m, old);
		this.unique(m, next, key, moved);
		this.parents(m, next, moved);
		if (pkOf(m, next) !== key) throw new Unsupported(`a new primary key on ${m.name}`);
		this.set(m, key, old, next);
		for (const run of later) run();
		return next;
	}

	/** Deletes rows with what their foreign keys say; a kept child refuses the statement. */
	remove(m: Model, rows: Row[]) {
		const held: (() => void)[] = [];
		this.removeInto(m, rows, held);
		for (const check of held) check();
	}
	private removeInto(m: Model, rows: Row[], held: (() => void)[]) {
		for (const row of rows) {
			const key = pkOf(m, row);
			if (!(this.state[m.name] as Table).rows.has(key)) continue;
			this.set(m, key, row, undefined);
			for (const rel of Object.values(m.relations)) {
				if (!rel.theirs) continue;
				const kids = related(this.state, rel, row);
				if (!kids.length) continue;
				const to = modelOf(rel.to);
				const back = Object.values(to.relations).find(
					(r) => r.to === m.name && r.fields?.join() === rel.theirs?.join(),
				) as Relation;
				const action = back.onDelete ?? (back.optional ? "SetNull" : "Restrict");
				if (action === "Cascade") this.removeInto(to, kids, held);
				else if (action === "SetNull")
					for (const kid of kids)
						this.set(to, pkOf(to, kid), kid, {
							...kid,
							...Object.fromEntries((back.fields as string[]).filter((f) => to.fields[f]?.optional).map((f) => [f, null])),
						});
				else
					held.push(() => {
						if (related(this.state, rel, row).length)
							throw known("P2003", `Foreign key constraint violated on ${rel.to}`, { modelName: m.name, field_name: rel.theirs?.join() });
					});
			}
		}
	}

	one(m: Model, where: Args): Row | undefined {
		return select(this.state, m, where)[0];
	}
}

function changed(f: Field, old: unknown, v: unknown): unknown {
	if (
		v === null || typeof v !== "object" || v instanceof Date || v instanceof Prisma.Decimal || Array.isArray(v) || f.type === "Json" ||
		// A Decimal of another library (the domain's) is a value, not an operation.
		typeof (v as { toFixed?: unknown }).toFixed === "function"
	)
		return v;
	const [[op, by] = [], more] = Object.entries(v).filter(([, x]) => x !== undefined);
	if (more || !op) throw new Unsupported(`update of ${JSON.stringify(v)}`);
	if (op === "set") return by;
	if (op !== "increment" && op !== "decrement" && op !== "multiply")
		return unsupportedOp(op);
	if (old === null) return null;
	const a = new Exact(String(old));
	const r = op === "increment" ? a.plus(String(by)) : op === "decrement" ? a.minus(String(by)) : a.mul(String(by));
	return f.type === "Int" ? r.toNumber() : f.type === "BigInt" ? BigInt(r.toFixed()) : r;
}
const Exact = Dec.clone({ precision: 200 });
const unsupportedOp = (op: string): never => {
	throw new Unsupported(`update operation ${op}`);
};

function defaultOf(m: Model, name: string, f: Field, now: Date): unknown {
	if (f.updatedAt) return now;
	const d = f.default;
	if (d?.fn === "now") return f.date ? coerce(m, name, f, now, true) : now;
	if (d?.fn === "autoincrement") return ++serial + 1_000_000_000n;
	if (d?.fn === "uuid") return globalThis.crypto.randomUUID();
	if (d?.fn === "cuid") return newId();
	if (d?.fn === "zero") return "0";
	if (d) return coerce(m, name, f, d.value, true);
	if (f.optional) return null;
	if (f.list) return [];
	throw new Prisma.PrismaClientValidationError(`${m.name}.${name} is missing`, { clientVersion: "device" });
}

const notFound = (m: Model) =>
	known("P2025", "An operation failed because it depends on one or more records that were required but not found.", { modelName: m.name });

function requireUnique(m: Model, where: Args) {
	const ok = m.uniques.some((u) =>
		u.fields.length === 1 ? where?.[u.fields[0] as string] !== undefined : where?.[u.name] !== undefined,
	);
	if (!ok) throw new Prisma.PrismaClientValidationError(`${m.name} needs a unique where`, { clientVersion: "device" });
}

/** The operations of one model over `view()`, with `write` running a statement. */
function delegate(m: Model, view: () => View, write: <T>(run: (v: View) => T) => T) {
	const many = (args: Args = {}) => {
		const s = view().state;
		return page(m, s, select(s, m, args.where as Args), args).map((r) => project(m, s, r, args));
	};
	const first = (args: Args = {}) => many({ ...args, take: 1 })[0] ?? null;
	const uniqueRow = (args: Args) => {
		requireUnique(m, args.where as Args);
		const v = view();
		const row = v.one(m, args.where as Args);
		return row ? project(m, v.state, row, args) : null;
	};
	const orThrow = (row: Row | null) => {
		if (!row) throw notFound(m);
		return row;
	};
	const listOf = (d: unknown) => (Array.isArray(d) ? d : [d]) as Args[];
	const ops: Record<string, (args: Args) => unknown> = {
		findMany: many,
		findFirst: first,
		findFirstOrThrow: (a) => orThrow(first(a)),
		findUnique: uniqueRow,
		findUniqueOrThrow: (a) => orThrow(uniqueRow(a)),
		count: (a = {}) => {
			const s = view().state;
			const rows = page(m, s, select(s, m, a.where as Args), a);
			return a.select ? (aggregate(m, rows, { _count: a.select })._count as Row) : rows.length;
		},
		aggregate: (a) => {
			const s = view().state;
			return aggregate(m, page(m, s, select(s, m, a.where as Args), a), a);
		},
		groupBy: (a) => groupBy(m, view().state, a),
		create: (a) =>
			write((v) => {
				const row = v.statement(() => v.insert(m, a.data as Args)) as Row;
				return project(m, v.state, v.one(m, idOf(m, row)) as Row, a);
			}),
		createMany: (a) =>
			write((v) => ({
				count: v.statement(() => listOf(a.data).map((d) => v.insert(m, d, a.skipDuplicates === true))).filter(Boolean).length,
			})),
		createManyAndReturn: (a) =>
			write((v) =>
				v.statement(() => listOf(a.data).map((d) => v.insert(m, d, a.skipDuplicates === true))).flatMap((r) => (r ? [project(m, v.state, r, a)] : [])),
			),
		update: (a) => {
			requireUnique(m, a.where as Args);
			return write((v) => {
				const row = v.one(m, a.where as Args);
				if (!row) throw notFound(m);
				const next = v.statement(() => v.update(m, row, a.data as Args));
				return project(m, v.state, v.one(m, idOf(m, next)) as Row, a);
			});
		},
		updateMany: (a) =>
			write((v) => {
				const rows = select(v.state, m, a.where as Args);
				v.statement(() => rows.map((r) => v.update(m, r, a.data as Args)));
				return { count: rows.length };
			}),
		updateManyAndReturn: (a) =>
			write((v) => {
				const rows = select(v.state, m, a.where as Args);
				return v.statement(() => rows.map((r) => v.update(m, r, a.data as Args))).map((r) => project(m, v.state, r, a));
			}),
		upsert: (a) => {
			requireUnique(m, a.where as Args);
			return write((v) => {
				const row = v.one(m, a.where as Args);
				const next = v.statement(() =>
					row ? v.update(m, row, a.update as Args) : (v.insert(m, a.create as Args) as Row),
				);
				return project(m, v.state, v.one(m, idOf(m, next)) as Row, a);
			});
		},
		delete: (a) => {
			requireUnique(m, a.where as Args);
			return write((v) => {
				const row = v.one(m, a.where as Args);
				if (!row) throw notFound(m);
				const out = project(m, v.state, row, a);
				v.statement(() => v.remove(m, [row]));
				return out;
			});
		},
		deleteMany: (a = {}) =>
			write((v) => {
				const rows = select(v.state, m, a.where as Args);
				v.statement(() => v.remove(m, rows));
				return { count: rows.length };
			}),
	};
	return Object.fromEntries(
		Object.entries(ops).map(([k, run]) => [k, async (args: Args) => {
			stats.calls++;
			stats.models.add(m.name);
			return run(args);
		}]),
	);
}
export const stats = { calls: 0, models: new Set<string>() };
const idOf = (m: Model, row: Row): Args =>
	Object.fromEntries(m.id.map((f) => [f, row[f]]));

const lower = (s: string) => (s[0] as string).toLowerCase() + s.slice(1);

export function createDeviceDb() {
	const committed: State = Object.fromEntries(
		Object.values(MODELS).map((m) => [m.name, new Table(m)]),
	);
	/** Puts a view's tables in place; a table someone else changed meanwhile refuses. */
	function commit(view: View, base: State) {
		for (const name of view.tablesWritten()) {
			if (committed[name] !== base[name])
				throw known("P2034", "Transaction write conflict", {});
			committed[name] = view.state[name] as Table;
		}
	}
	const members = (view: () => View, write: <T>(run: (v: View) => T) => T) => {
		const out: Record<string, unknown> = Object.fromEntries(
			Object.values(MODELS).map((m) => [lower(m.name), delegate(m, view, write)]),
		);
		const raw = async (first: unknown, ...values: unknown[]) => {
			const q = Array.isArray(first)
				? Prisma.sql(first as unknown as TemplateStringsArray, ...values)
				: (first as Prisma.Sql);
			return write((v) => runRaw(v, client, q.strings.join("?").replace(/\s+/g, " ").trim(), q.values));
		};
		out.$queryRaw = raw;
		out.$executeRaw = raw;
		const client = out;
		return out;
	};
	const autocommit = <T>(run: (v: View) => T): T => {
		const base = { ...committed };
		const v = new View({ ...committed });
		const out = run(v);
		commit(v, base);
		return out;
	};
	const db = members(() => new View(committed), autocommit);
	let queue: Promise<unknown> = Promise.resolve();
	db.$transaction = (work: (tx: unknown) => Promise<unknown>) => {
		const run = async () => {
			const base = { ...committed };
			const v = new View({ ...committed });
			// `savepoint` drops ownership, so what it owned must still commit.
			const out = await work(members(() => v, (f) => f(v)));
			for (const name of Object.keys(committed))
				if (v.state[name] !== base[name]) {
					if (committed[name] !== base[name])
						throw known("P2034", "Transaction write conflict", {});
					committed[name] = v.state[name] as Table;
				}
			return out;
		};
		const mine = queue.then(run);
		queue = mine.catch(() => undefined);
		return mine;
	};
	return {
		db,
		/** Puts rows in as they were read; no trigger, check or default runs. */
		load(model: string, rows: readonly Row[]) {
			const m = modelOf(model);
			const t = committed[model] as Table;
			for (const r of rows) {
				const row: Row = {};
				for (const [k, f] of Object.entries(m.fields))
					row[k] = r[k] === undefined ? (f.optional ? null : defaultOf(m, k, f, new Date(0))) : coerce(m, k, f, r[k], false);
				t.put(pkOf(m, row), row);
			}
		},
		state: committed,
	};
}
