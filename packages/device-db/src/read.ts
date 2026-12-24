import { Dec } from "@retrospend/domain/precise-decimal";
import { Prisma } from "~prisma";
import { compile, related, type State, select as rowsWhere } from "./filter";
import {
	compare,
	type Field,
	keyOfValue,
	type Model,
	modelOf,
	type Relation,
	type Row,
	Unsupported,
} from "./table";

type Args = Record<string, unknown>;
type Cmp = (a: Row, b: Row) => number;

const listOf = <T>(v: T | T[] | undefined): T[] =>
	v === undefined ? [] : Array.isArray(v) ? v : [v];

/** Postgres: nulls last ascending, first descending, unless `nulls` says. */
function orderOne(read: (r: Row) => unknown, spec: unknown): Cmp {
	const { sort, nulls } =
		typeof spec === "string"
			? { sort: spec, nulls: undefined }
			: (spec as { sort: string; nulls?: string });
	const dir = sort === "desc" ? -1 : 1;
	const nullSide = nulls ? (nulls === "first" ? -1 : 1) : dir;
	return (a, b) => {
		const x = read(a) ?? null;
		const y = read(b) ?? null;
		if (x === null || y === null)
			return x === y ? 0 : x === null ? nullSide : -nullSide;
		return dir * compare(x, y);
	};
}

function orderKeys(m: Model, state: State, order: Args): Cmp[] {
	return Object.entries(order)
		.filter(([, v]) => v !== undefined)
		.flatMap(([key, spec]) => {
			const f = m.fields[key];
			if (f) {
				if (f.values) return [orderOne((r) => (r[key] == null ? null : f.values?.indexOf(r[key] as string)), spec)];
				return [orderOne((r) => r[key], spec)];
			}
			const rel = m.relations[key];
			if (!rel) throw new Unsupported(`orderBy ${m.name}.${key}`);
			if (rel.many) {
				const count = (spec as Args)._count;
				if (!count) throw new Unsupported(`orderBy ${m.name}.${key}`);
				return [orderOne((r) => related(state, rel, r).length, count)];
			}
			// A row whose relation is missing sorts as null, as the join gives it.
			return orderKeys(modelOf(rel.to), state, spec as Args).map(
				(cmp): Cmp =>
					(a, b) =>
						cmp(related(state, rel, a)[0] ?? {}, related(state, rel, b)[0] ?? {}),
			);
		});
}

function sorted(m: Model, state: State, rows: Row[], orderBy: unknown): Row[] {
	const keys = listOf(orderBy as Args | Args[] | undefined).flatMap((o) =>
		orderKeys(m, state, o),
	);
	if (!keys.length) return rows;
	return rows.sort((a, b) => {
		for (const k of keys) {
			const c = k(a, b);
			if (c) return c;
		}
		return 0;
	});
}

/** Order, distinct, cursor, skip and take, in Prisma's order. */
export function page(m: Model, state: State, found: Row[], args: Args): Row[] {
	let rows = sorted(m, state, found, args.orderBy);
	const distinct = listOf(args.distinct as string | string[] | undefined);
	if (distinct.length) {
		const seen = new Set<string>();
		rows = rows.filter((r) => {
			const k = JSON.stringify(distinct.map((d) => String(keyOfValue(r[d]))));
			return seen.has(k) ? false : !!seen.add(k);
		});
	}
	const take = args.take as number | undefined;
	if (take !== undefined && take < 0) throw new Unsupported("a negative take");
	let from = 0;
	if (args.cursor) {
		const t = compile(m, args.cursor as Args);
		from = rows.findIndex((r) => t(r, state) === true);
		if (from < 0) return [];
	}
	from += (args.skip as number | undefined) ?? 0;
	return from || take !== undefined
		? rows.slice(from, take === undefined ? undefined : from + take)
		: rows;
}

const outValue = (f: Field, v: unknown) =>
	v instanceof Date
		? new Date(v)
		: f.list
			? [...(v as unknown[])]
			: f.type === "Json" && v !== null
				? JSON.parse(JSON.stringify(v))
				: v;

function countOf(m: Model, state: State, row: Row, spec: unknown): Row {
	const want =
		spec === true
			? Object.fromEntries(
					Object.entries(m.relations).flatMap(([k, r]) => (r.many ? [[k, true]] : [])),
				)
			: ((spec as Args).select as Args);
	const out: Row = {};
	for (const [k, v] of Object.entries(want)) {
		if (!v) continue;
		const rel = m.relations[k];
		if (!rel) throw new Unsupported(`_count ${m.name}.${k}`);
		const rows = related(state, rel, row);
		const where = v === true ? undefined : ((v as Args).where as Args);
		const t = where ? compile(modelOf(rel.to), where) : null;
		out[k] = t ? rows.filter((r) => t(r, state) === true).length : rows.length;
	}
	return out;
}

function relationOf(state: State, rel: Relation, row: Row, spec: unknown) {
	const to = modelOf(rel.to);
	const args = spec === true ? {} : (spec as Args);
	let rows = related(state, rel, row);
	if (args.where) {
		const t = compile(to, args.where as Args);
		rows = rows.filter((r) => t(r, state) === true);
	}
	if (!rel.many) return rows[0] ? project(to, state, rows[0], args) : null;
	return page(to, state, rows, args).map((r) => project(to, state, r, args));
}

const ARGS = new Set(["where", "select", "include", "omit", "orderBy", "take", "skip", "cursor", "distinct", "relationLoadStrategy"]);

/** A row as `select`, `include` or `omit` shape it. */
export function project(m: Model, state: State, row: Row, args: Args): Row {
	for (const k of Object.keys(args))
		if (!ARGS.has(k) && args[k] !== undefined && !WRITE_ARGS.has(k))
			throw new Unsupported(`argument ${k} on ${m.name}`);
	const out: Row = {};
	const picked = args.select as Args | undefined;
	const omit = (args.omit as Args | undefined) ?? {};
	if (!picked)
		for (const [k, f] of Object.entries(m.fields))
			if (f.type !== "Unsupported" && !omit[k]) out[k] = outValue(f, row[k]);
	for (const [k, v] of Object.entries(picked ?? (args.include as Args) ?? {})) {
		if (!v) continue;
		if (k === "_count") out[k] = countOf(m, state, row, v);
		else if (m.fields[k]) out[k] = outValue(m.fields[k] as Field, row[k]);
		else if (m.relations[k])
			out[k] = relationOf(state, m.relations[k] as Relation, row, v);
		else throw new Unsupported(`select ${m.name}.${k}`);
	}
	return out;
}
const WRITE_ARGS = new Set(["data", "create", "update", "skipDuplicates"]);

/** _count, _sum, _min and _max over rows. Sums are exact, as numeric sums are. */
export function aggregate(m: Model, rows: Row[], args: Args): Row {
	const out: Row = {};
	const each = (spec: unknown, read: (k: string) => unknown) =>
		Object.fromEntries(
			Object.entries(spec as Args).flatMap(([k, v]) => (v ? [[k, read(k)]] : [])),
		);
	const values = (k: string) => {
		if (!m.fields[k]) throw new Unsupported(`aggregate ${m.name}.${k}`);
		return rows.map((r) => r[k]).filter((v) => v !== null);
	};
	if (args._count)
		out._count =
			args._count === true
				? rows.length
				: each(args._count, (k) => (k === "_all" ? rows.length : values(k).length));
	if (args._sum)
		out._sum = each(args._sum, (k) => {
			const vs = values(k);
			if (!vs.length) return null;
			const sum = vs.reduce<InstanceType<typeof Dec>>((s, v) => s.plus(String(v)), new Dec(0));
			const type = m.fields[k]?.type;
			if (type === "Decimal") return new Prisma.Decimal(sum.toFixed());
			return type === "BigInt" ? BigInt(sum.toFixed()) : sum.toNumber();
		});
	for (const [op, dir] of [["_min", -1], ["_max", 1]] as const)
		if (args[op])
			out[op] = each(args[op], (k) => {
				const vs = values(k);
				return vs.length
					? vs.reduce<unknown>((a, b) => (compare(b, a) * dir > 0 ? b : a), vs[0])
					: null;
			});
	if (args._avg) throw new Unsupported("_avg");
	return out;
}

export function groupBy(m: Model, state: State, args: Args): Row[] {
	if (args.having) throw new Unsupported("having");
	const by = listOf(args.by as string | string[]);
	const groups = new Map<string, Row[]>();
	for (const r of rowsWhere(state, m, args.where as Args)) {
		const k = JSON.stringify(by.map((f) => (r[f] === null ? null : String(keyOfValue(r[f])))));
		const g = groups.get(k);
		if (g) g.push(r);
		else groups.set(k, [r]);
	}
	const out = [...groups.values()].map((rows): [Row, Row[]] => [
		{
			...Object.fromEntries(by.map((f) => [f, (rows[0] as Row)[f]])),
			...aggregate(m, rows, args),
		},
		rows,
	]);
	type Group = [Row, Row[]];
	const orders: Args[] = listOf(args.orderBy as Args | Args[] | undefined);
	const keys = orders.flatMap((o) =>
		Object.entries(o).map(([k, spec]): ((a: Group, b: Group) => number) => {
			if (!k.startsWith("_")) {
				const c = orderOne((r) => r[k], spec);
				return (a, b) => c(a[0], b[0]);
			}
			const [f, dir] = Object.entries(spec as Args)[0] as [string, unknown];
			const read = (x: [Row, Row[]]) =>
				(aggregate(m, x[1], { [k]: { [f]: true } })[k] as Row)[f];
			const c = orderOne((r) => r.v, dir);
			return (a, b) => c({ v: read(a) }, { v: read(b) });
		}),
	);
	out.sort((a, b) => {
		for (const k of keys) {
			const c = k(a, b);
			if (c) return c;
		}
		return 0;
	});
	const from = (args.skip as number | undefined) ?? 0;
	return out
		.slice(from, args.take === undefined ? undefined : from + (args.take as number))
		.map(([r]) => r);
}
