/** `where`, with SQL's three values: a comparison with NULL is unknown, not false. */
import { Prisma } from "~prisma";
import {
	type Field,
	type Model,
	modelOf,
	type Relation,
	type Row,
	Unsupported,
} from "./model";
import type { Table } from "./table";
import { coerce, compare, JSON_NULL, keyOf } from "./values";

export type State = Record<string, Table>;
export type Where = Record<string, unknown>;
/** null is unknown. */
type Truth = boolean | null;
export type Test = (row: Row, state: State) => Truth;

const NULLS: readonly unknown[] = [
	Prisma.DbNull,
	Prisma.JsonNull,
	Prisma.AnyNull,
];

const isPlain = (v: unknown): v is Where =>
	!!v &&
	typeof v === "object" &&
	!Array.isArray(v) &&
	!(v instanceof Date) &&
	!(v instanceof Prisma.Decimal) &&
	!NULLS.includes(v);

/** AND stops at false, OR at true; an unknown is kept until one of them decides. */
function join(tests: readonly Test[], stop: boolean): Test {
	if (tests.length === 1) return tests[0] as Test;
	return (row, state) => {
		let out: Truth = !stop;
		for (const t of tests) {
			const r = t(row, state);
			if (r === stop) return stop;
			if (r === null) out = null;
		}
		return out;
	};
}
const and = (tests: readonly Test[]) => join(tests, false);
const or = (tests: readonly Test[]) => join(tests, true);
const not =
	(t: Test): Test =>
	(row, state) => {
		const r = t(row, state);
		return r === null ? null : !r;
	};

/** The rows of `rel` that belong to `row`. */
export function related(state: State, rel: Relation, row: Row): Row[] {
	return matching(state[rel.to] as Table, rel.theirs, rel.mine, row);
}

/** The rows of `table` whose `columns` equal the `from` columns of `row`. */
export function matching(
	table: Table,
	columns: readonly string[],
	from: readonly string[],
	row: Row,
): Row[] {
	const values = from.map((f) => row[f]);
	if (values.some((v) => v === null || v === undefined)) return [];
	return [...table.by(columns[0] as string, values[0]).values()].filter((r) =>
		columns.every((c, i) => i === 0 || keyOf(r[c]) === keyOf(values[i])),
	);
}

function jsonTest(name: string, cond: unknown): Test {
	const isNull = (which: unknown): Test => {
		if (which === Prisma.JsonNull) return (row) => row[name] === JSON_NULL;
		if (which === Prisma.AnyNull)
			return (row) => row[name] === null || row[name] === JSON_NULL;
		return (row) => row[name] === null;
	};
	if (cond === null || NULLS.includes(cond)) return isNull(cond);
	if (!isPlain(cond)) throw new Unsupported(`the Json filter on ${name}`);
	const { path, equals, not: isNot, ...rest } = cond;
	if (Object.values(rest).some((v) => v !== undefined))
		throw new Unsupported(`the Json filter ${Object.keys(rest)} on ${name}`);
	if (isNot !== undefined) {
		if (!NULLS.includes(isNot) || path)
			throw new Unsupported(`the Json filter not on ${name}`);
		return not(isNull(isNot));
	}
	if (NULLS.includes(equals) && !path) return isNull(equals);
	const want = JSON.stringify(equals);
	return (row) => {
		let v: unknown = row[name] === JSON_NULL ? null : row[name];
		for (const p of (path as string[] | undefined) ?? [])
			v = (v as Where | null | undefined)?.[p];
		return v === undefined || v === null ? null : JSON.stringify(v) === want;
	};
}

/** `col <op> value` on the operators a scalar filter names. */
function operator(
	m: Model,
	name: string,
	f: Field,
	op: string,
	v: unknown,
	insensitive: boolean,
): Test {
	const onValue =
		(test: (x: unknown) => boolean): Test =>
		(row) =>
			row[name] === null ? null : test(row[name]);
	const bound = () => coerce(m, name, f, v, false);
	const fold = (x: unknown) =>
		insensitive ? String(x).toLowerCase() : String(x);
	switch (op) {
		case "equals": {
			if (v === null) return (row) => row[name] === null;
			if (insensitive) return onValue((x) => fold(x) === fold(v));
			const want = keyOf(bound());
			return onValue((x) => keyOf(x) === want);
		}
		case "not":
			if (v === null) return (row) => row[name] !== null;
			return not(scalarTest(m, name, f, v));
		case "in":
		case "notIn": {
			const wanted = new Set(
				(v as unknown[]).map((x) => keyOf(coerce(m, name, f, x, false))),
			);
			const isIn = onValue((x) => wanted.has(keyOf(x)));
			return op === "in" ? isIn : not(isIn);
		}
		case "lt":
		case "lte":
		case "gt":
		case "gte": {
			if (f.values) throw new Unsupported(`${op} on the enum ${name}`);
			const want = bound();
			return onValue((x) => {
				const c = compare(x, want);
				if (op === "lt") return c < 0;
				if (op === "lte") return c <= 0;
				return op === "gt" ? c > 0 : c >= 0;
			});
		}
		case "contains":
			return onValue((x) => fold(x).includes(fold(v)));
		case "startsWith":
			return onValue((x) => fold(x).startsWith(fold(v)));
		case "endsWith":
			return onValue((x) => fold(x).endsWith(fold(v)));
		case "has":
			return onValue((x) => (x as unknown[]).includes(v));
		default:
			throw new Unsupported(`the filter ${op} on ${m.name}.${name}`);
	}
}

function scalarTest(m: Model, name: string, f: Field, cond: unknown): Test {
	if (f.type === "Json") return jsonTest(name, cond);
	if (!isPlain(cond)) {
		if (f.list) throw new Unsupported(`equality of the list ${name}`);
		return operator(m, name, f, "equals", cond, false);
	}
	const insensitive = cond.mode === "insensitive";
	return and(
		Object.entries(cond)
			.filter(([op, v]) => v !== undefined && op !== "mode")
			.map(([op, v]) => operator(m, name, f, op, v, insensitive)),
	);
}

function relationTest(rel: Relation, cond: unknown): Test {
	const none: Test = (row, state) => related(state, rel, row).length === 0;
	const some = (w: unknown): Test => {
		if (w === null) return none;
		const t = compile(modelOf(rel.to), w as Where);
		return (row, state) =>
			related(state, rel, row).some((r) => t(r, state) === true);
	};
	if (cond === null) return none;
	if (!isPlain(cond)) throw new Unsupported(`a filter to ${rel.to}`);
	if (!rel.many && !("is" in cond) && !("isNot" in cond)) return some(cond);
	return and(
		Object.entries(cond)
			.filter(([, w]) => w !== undefined)
			.map(([op, w]) => {
				if (op === (rel.many ? "some" : "is")) return some(w);
				if (op === (rel.many ? "none" : "isNot")) return not(some(w));
				if (op === "every" && rel.many) return not(some({ NOT: w }));
				throw new Unsupported(`the relation filter ${op}`);
			}),
	);
}

export const listOf = <T>(v: T | readonly T[] | undefined): T[] =>
	v === undefined ? [] : Array.isArray(v) ? [...v] : [v as T];

/** A `where` as a test of one row. */
export function compile(m: Model, where: Where | undefined): Test {
	const tests = Object.entries(where ?? {}).flatMap(([key, v]): Test[] => {
		if (v === undefined) return [];
		const each = () =>
			listOf<Where>(v as Where | Where[]).map((w) => compile(m, w));
		if (key === "AND") return each();
		if (key === "OR") return [or(each())];
		if (key === "NOT") return each().map(not);
		const field = m.fields[key];
		if (field) return [scalarTest(m, key, field, v)];
		const rel = m.relations[key];
		if (rel) return [relationTest(rel, v)];
		if (m.uniques.some((u) => u.name === key)) return [compile(m, v as Where)];
		throw new Unsupported(`the filter ${m.name}.${key}`);
	});
	return and(tests);
}

/** Past this many values a scan of the table is as good as the index. */
const MOST_LOOKUPS = 2000;

/** The narrowest set of rows an equality or an `in` on a text column leaves, or every row. */
function candidates(table: Table, where: Where | undefined): Iterable<Row> {
	const m = table.model;
	let best: ReadonlyMap<string, Row>[] | null = null;
	let size = table.rows.size;
	const look = (w: Where) => {
		for (const [key, v] of Object.entries(w)) {
			if (v === undefined || v === null) continue;
			if (key === "AND") {
				for (const x of listOf<Where>(v as Where | Where[])) if (x) look(x);
				continue;
			}
			const f = m.fields[key];
			if (!f) {
				if (m.uniques.some((u) => u.name === key)) look(v as Where);
				continue;
			}
			if (f.list || (f.type !== "String" && f.type !== "Enum")) continue;
			const cond: Where = isPlain(v) ? v : { equals: v };
			if (cond.mode === "insensitive") continue;
			const values =
				typeof cond.equals === "string"
					? [cond.equals]
					: Array.isArray(cond.in)
						? [...new Set(cond.in as unknown[])]
						: null;
			if (!values || values.length > MOST_LOOKUPS) continue;
			const hits = values.map((x) => table.by(key, x));
			const n = hits.reduce((sum, h) => sum + h.size, 0);
			if (n < size) {
				size = n;
				best = hits;
			}
		}
	};
	look(where ?? {});
	if (best === null) return table.rows.values();
	return (best as ReadonlyMap<string, Row>[]).flatMap((b) => [...b.values()]);
}

/** The rows of a model that a `where` keeps. */
export function select(
	state: State,
	m: Model,
	where: Where | undefined,
): Row[] {
	const t = compile(m, where);
	const out: Row[] = [];
	for (const row of candidates(state[m.name] as Table, where))
		if (t(row, state) === true) out.push(row);
	return out;
}
