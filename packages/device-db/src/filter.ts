import { Prisma } from "~prisma";
import {
	coerce,
	compare,
	type Field,
	type Model,
	modelOf,
	type Relation,
	type Row,
	type Table,
	Unsupported,
} from "./table";

export type State = Record<string, Table>;
/** SQL's three values: null is unknown. */
type Tri = boolean | null;
type Test = (row: Row, state: State) => Tri;
type Where = Record<string, unknown>;

const isPlain = (v: unknown): v is Where =>
	!!v &&
	typeof v === "object" &&
	!Array.isArray(v) &&
	!(v instanceof Date) &&
	!(v instanceof Prisma.Decimal) &&
	v !== Prisma.DbNull &&
	v !== Prisma.JsonNull &&
	v !== Prisma.AnyNull;

const and =
	(tests: Test[]): Test =>
	(row, state) => {
		let out: Tri = true;
		for (const t of tests) {
			const r = t(row, state);
			if (r === false) return false;
			if (r === null) out = null;
		}
		return out;
	};
const or =
	(tests: Test[]): Test =>
	(row, state) => {
		let out: Tri = false;
		for (const t of tests) {
			const r = t(row, state);
			if (r === true) return true;
			if (r === null) out = null;
		}
		return out;
	};
const not =
	(t: Test): Test =>
	(row, state) => {
		const r = t(row, state);
		return r === null ? null : !r;
	};

/** Rows of `rel` that belong to `row`. */
export function related(state: State, rel: Relation, row: Row): Row[] {
	const table = state[rel.to] as Table;
	const theirs = (rel.fields ? rel.refs : rel.theirs) as string[];
	const mine = (rel.fields ?? rel.mine) as string[];
	const values = mine.map((f) => row[f]);
	if (values.some((v) => v === null || v === undefined)) return [];
	const hit = table.by(theirs[0] as string, values[0]);
	if (!hit) return [];
	const out: Row[] = [];
	for (const r of hit.values()) {
		let same = true;
		for (let i = 1; i < theirs.length; i++)
			if (compare(r[theirs[i] as string], values[i]) !== 0) same = false;
		if (same) out.push(r);
	}
	return out;
}

function textTest(op: string, needle: string, insensitive: boolean) {
	const n = insensitive ? needle.toLowerCase() : needle;
	return (v: string) => {
		const s = insensitive ? v.toLowerCase() : v;
		if (op === "contains") return s.includes(n);
		return op === "startsWith" ? s.startsWith(n) : s.endsWith(n);
	};
}

function jsonTest(name: string, cond: unknown): Test {
	if (cond === Prisma.DbNull || cond === Prisma.AnyNull || cond === null)
		return (row) => row[name] === null;
	if (!isPlain(cond)) throw new Unsupported(`Json filter on ${name}`);
	const { path, equals, not: isNot, ...rest } = cond;
	if (Object.values(rest).some((v) => v !== undefined))
		throw new Unsupported(`Json filter ${Object.keys(rest)} on ${name}`);
	const read = (row: Row): unknown => {
		let v: unknown = row[name];
		for (const p of (path as string[]) ?? [])
			v = (v as Row | null | undefined)?.[p];
		return v === undefined ? null : v;
	};
	if (isNot !== undefined) {
		if (isNot === Prisma.DbNull || isNot === Prisma.AnyNull)
			return (row) => read(row) !== null;
		throw new Unsupported(`Json not on ${name}`);
	}
	if (equals === Prisma.DbNull || equals === Prisma.AnyNull)
		return (row) => read(row) === null;
	const want = JSON.stringify(equals);
	return (row) => {
		const v = read(row);
		return v === null ? null : JSON.stringify(v) === want;
	};
}

function scalarTest(m: Model, name: string, f: Field, cond: unknown): Test {
	if (f.type === "Json") return jsonTest(name, cond);
	if (cond === null) return (row) => row[name] === null;
	const equals = (v: unknown): Test => {
		if (v === null) return (row) => row[name] === null;
		if (f.list) throw new Unsupported(`list filter ${m.name}.${name}`);
		const want = coerce(m, name, f, v, false);
		if (typeof want === "object" || typeof want === "bigint")
			return (row) =>
				row[name] === null ? null : compare(row[name], want) === 0;
		return (row) => (row[name] === null ? null : row[name] === want);
	};
	if (!isPlain(cond)) return equals(cond);
	const tests: Test[] = [];
	const insensitive = cond.mode === "insensitive";
	for (const [op, v] of Object.entries(cond)) {
		if (v === undefined || op === "mode") continue;
		switch (op) {
			case "equals":
				if (insensitive)
					tests.push((row) =>
						row[name] === null
							? null
							: String(row[name]).toLowerCase() === String(v).toLowerCase(),
					);
				else tests.push(equals(v));
				break;
			case "not":
				if (v === null) tests.push((row) => row[name] !== null);
				else tests.push(not(scalarTest(m, name, f, v)));
				break;
			case "in":
			case "notIn": {
				const list = (v as unknown[]).map((x) => coerce(m, name, f, x, false));
				const simple = new Set(list.map((x) => (typeof x === "object" ? String(x instanceof Date ? x.getTime() : x) : x)));
				const has: Test = (row) => {
					const x = row[name];
					if (x === null) return null;
					return simple.has(typeof x === "object" ? String(x instanceof Date ? x.getTime() : x) : x);
				};
				tests.push(op === "in" ? has : not(has));
				break;
			}
			case "lt":
			case "lte":
			case "gt":
			case "gte": {
				const want = coerce(m, name, f, v, false);
				tests.push((row) => {
					const x = row[name];
					if (x === null) return null;
					const c = compare(x, want);
					return op === "lt" ? c < 0 : op === "lte" ? c <= 0 : op === "gt" ? c > 0 : c >= 0;
				});
				break;
			}
			case "contains":
			case "startsWith":
			case "endsWith": {
				const t = textTest(op, String(v), insensitive);
				tests.push((row) => (row[name] === null ? null : t(row[name] as string)));
				break;
			}
			case "has":
				tests.push((row) => (row[name] as unknown[]).includes(v));
				break;
			default:
				throw new Unsupported(`filter ${op} on ${m.name}.${name}`);
		}
	}
	return and(tests);
}

function relationTest(rel: Relation, cond: unknown): Test {
	const some = (w: unknown): Test => {
		const t = compile(modelOf(rel.to), w as Where);
		return (row, state) =>
			related(state, rel, row).some((r) => t(r, state) === true);
	};
	const none = (row: Row, state: State) => related(state, rel, row).length === 0;
	if (cond === null) return none;
	if (!isPlain(cond)) throw new Unsupported(`relation filter to ${rel.to}`);
	const tests: Test[] = [];
	if (rel.many) {
		for (const [op, w] of Object.entries(cond)) {
			if (w === undefined) continue;
			if (op === "some") tests.push(some(w));
			else if (op === "none") tests.push(not(some(w)));
			else if (op === "every") tests.push(not(some({ NOT: w })));
			else throw new Unsupported(`relation filter ${op}`);
		}
		return and(tests);
	}
	if ("is" in cond || "isNot" in cond) {
		if (cond.is !== undefined) tests.push(cond.is === null ? none : some(cond.is));
		if (cond.isNot !== undefined)
			tests.push(not(cond.isNot === null ? none : some(cond.isNot)));
		return and(tests);
	}
	return some(cond);
}

const listOf = (v: unknown): Where[] =>
	(Array.isArray(v) ? v : [v]).filter((x) => x !== undefined);

export function compile(m: Model, where: Where | undefined): Test {
	const tests: Test[] = [];
	for (const [key, v] of Object.entries(where ?? {})) {
		if (v === undefined) continue;
		if (key === "AND") tests.push(...listOf(v).map((w) => compile(m, w)));
		else if (key === "OR") tests.push(or(listOf(v).map((w) => compile(m, w))));
		else if (key === "NOT")
			tests.push(...listOf(v).map((w) => not(compile(m, w))));
		else if (m.fields[key])
			tests.push(scalarTest(m, key, m.fields[key] as Field, v));
		else if (m.relations[key])
			tests.push(relationTest(m.relations[key] as Relation, v));
		else {
			const u = m.uniques.find((x) => x.name === key);
			if (!u) throw new Unsupported(`where ${m.name}.${key}`);
			tests.push(compile(m, v as Where));
		}
	}
	return tests.length === 1 ? (tests[0] as Test) : and(tests);
}

/** The narrowest rows an equality or `in` on a text column leaves, or every row. */
function candidates(table: Table, where: Where | undefined): Iterable<Row> {
	const m = table.model;
	let best: Map<string, Row>[] | null = null;
	let size = table.rows.size;
	const look = (w: Where | undefined) => {
		for (const [key, v] of Object.entries(w ?? {})) {
			if (v === undefined || v === null) continue;
			if (key === "AND") {
				for (const x of listOf(v)) look(x);
				continue;
			}
			const f = m.fields[key];
			if (!f) {
				if (m.uniques.some((u) => u.name === key)) look(v as Where);
				continue;
			}
			if (f.list || (f.type !== "String" && f.type !== "Enum")) continue;
			const cond = isPlain(v) ? v : { equals: v };
			if (cond.mode === "insensitive") continue;
			const values =
				typeof cond.equals === "string"
					? [cond.equals]
					: Array.isArray(cond.in)
						? [...new Set(cond.in)]
						: null;
			if (!values || values.length > 2000) continue;
			const hits = values.flatMap((x) => table.by(key, x) ?? []);
			const n = hits.reduce((s, h) => s + h.size, 0);
			if (n < size) {
				size = n;
				best = hits;
			}
		}
	};
	look(where);
	if (!best) return table.rows.values();
	return (best as Map<string, Row>[]).flatMap((b) => [...b.values()]);
}

export function select(state: State, m: Model, where: Where | undefined): Row[] {
	const t = compile(m, where);
	const out: Row[] = [];
	for (const row of candidates(state[m.name] as Table, where))
		if (t(row, state) === true) out.push(row);
	return out;
}
