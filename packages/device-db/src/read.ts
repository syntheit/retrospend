/** What a query answers: order, page, shape, aggregates and groups. */
import { Dec } from "@retrospend/domain/precise-decimal";
import { Prisma } from "~prisma";
import {
	compile,
	listOf,
	related,
	type State,
	select,
	type Where,
} from "./filter";
import {
	type Model,
	modelOf,
	type Relation,
	type Row,
	Unsupported,
} from "./model";
import { compare, keyOf, outOf } from "./values";

export type Args = Record<string, unknown>;
type Cmp<T> = (a: T, b: T) => number;

/** The first of several orders that tells two apart. */
function byAll<T>(orders: readonly Cmp<T>[]): Cmp<T> {
	return (a, b) => {
		for (const order of orders) {
			const c = order(a, b);
			if (c !== 0) return c;
		}
		return 0;
	};
}

/** Postgres puts nulls last ascending and first descending, unless `nulls` says. */
function orderOne<T>(read: (x: T) => unknown, spec: unknown): Cmp<T> {
	const { sort, nulls } =
		typeof spec === "string"
			? { sort: spec, nulls: undefined }
			: (spec as { sort: string; nulls?: string });
	const sign = sort === "desc" ? -1 : 1;
	const nullSide = nulls ? (nulls === "first" ? -1 : 1) : sign;
	return (a, b) => {
		const x = read(a) ?? null;
		const y = read(b) ?? null;
		if (x === null || y === null)
			return x === y ? 0 : x === null ? nullSide : -nullSide;
		return sign * compare(x, y);
	};
}

function ordersOf(m: Model, state: State, orderBy: Args): Cmp<Row>[] {
	return Object.entries(orderBy)
		.filter(([, spec]) => spec !== undefined)
		.flatMap(([key, spec]) => {
			const f = m.fields[key];
			if (f) {
				const { values } = f;
				if (!values) return [orderOne((r: Row) => r[key], spec)];
				const rank = (v: unknown) =>
					v === null || v === undefined ? null : values.indexOf(v as string);
				return [orderOne((r: Row) => rank(r[key]), spec)];
			}
			const rel = m.relations[key];
			const count = rel?.many ? (spec as Args)._count : undefined;
			if (count)
				return [
					orderOne(
						(r: Row) => related(state, rel as Relation, r).length,
						count,
					),
				];
			if (!rel || rel.many) throw new Unsupported(`order by ${m.name}.${key}`);
			// A row whose relation is missing sorts as null, as the join gives it.
			const inner = byAll(ordersOf(modelOf(rel.to), state, spec as Args));
			const of = (r: Row) => related(state, rel, r)[0] ?? {};
			return [(a: Row, b: Row) => inner(of(a), of(b))];
		});
}

/** Order, distinct, cursor, skip and take, in Prisma's order. A negative `take` counts back from the end or the cursor. */
export function page(m: Model, state: State, found: Row[], args: Args): Row[] {
	const orders = listOf<Args>(
		args.orderBy as Args | Args[] | undefined,
	).flatMap((o) => ordersOf(m, state, o));
	let rows = orders.length ? found.sort(byAll(orders)) : found;
	const distinct = listOf(args.distinct as string | string[] | undefined);
	if (distinct.length) {
		const seen = new Set<string>();
		rows = rows.filter((r) => {
			const k = groupKey(r, distinct);
			return seen.has(k) ? false : !!seen.add(k);
		});
	}
	const take = args.take as number | undefined;
	const back = take !== undefined && take < 0;
	if (back) rows = [...rows].reverse();
	let from = (args.skip as number | undefined) ?? 0;
	if (args.cursor) {
		const t = compile(m, args.cursor as Where);
		const at = rows.findIndex((r) => t(r, state) === true);
		if (at < 0) return [];
		from += at;
	}
	const out =
		from || take !== undefined
			? rows.slice(from, take === undefined ? undefined : from + Math.abs(take))
			: rows;
	return back ? out.reverse() : out;
}

const groupKey = (r: Row, by: readonly string[]) =>
	JSON.stringify(by.map((f) => (r[f] === null ? null : String(keyOf(r[f])))));

function countsOf(m: Model, state: State, row: Row, spec: unknown): Row {
	const wanted: Args =
		spec === true
			? Object.fromEntries(
					Object.entries(m.relations)
						.filter(([, r]) => r.many)
						.map(([k]) => [k, true]),
				)
			: ((spec as Args).select as Args);
	return Object.fromEntries(
		Object.entries(wanted)
			.filter(([, v]) => v)
			.map(([k, v]) => {
				const rel = m.relations[k];
				if (!rel) throw new Unsupported(`_count of ${m.name}.${k}`);
				const t = compile(
					modelOf(rel.to),
					v === true ? undefined : ((v as Args).where as Where),
				);
				return [
					k,
					related(state, rel, row).filter((r) => t(r, state) === true).length,
				];
			}),
	);
}

function relationOf(state: State, rel: Relation, row: Row, spec: unknown) {
	const to = modelOf(rel.to);
	const args = spec === true ? {} : (spec as Args);
	const t = compile(to, args.where as Where | undefined);
	const rows = related(state, rel, row).filter((r) => t(r, state) === true);
	if (!rel.many) return rows[0] ? project(to, state, rows[0], args) : null;
	return page(to, state, rows, args).map((r) => project(to, state, r, args));
}

/** Every argument a call can have; another one throws instead of being ignored. */
const ARGUMENTS = new Set([
	"where",
	"select",
	"include",
	"omit",
	"orderBy",
	"take",
	"skip",
	"cursor",
	"distinct",
	"relationLoadStrategy",
	"data",
	"create",
	"update",
	"skipDuplicates",
]);

/** A row as `select`, `include` or `omit` shape it. */
export function project(m: Model, state: State, row: Row, args: Args): Row {
	for (const k of Object.keys(args))
		if (!ARGUMENTS.has(k) && args[k] !== undefined)
			throw new Unsupported(`the argument ${k} on ${m.name}`);
	const out: Row = {};
	const picked = args.select as Args | undefined;
	const omitted = (args.omit as Args | undefined) ?? {};
	if (!picked)
		for (const [k, f] of Object.entries(m.fields))
			if (!omitted[k]) out[k] = outOf(f, row[k]);
	const wanted = picked ?? (args.include as Args | undefined) ?? {};
	for (const [k, v] of Object.entries(wanted)) {
		if (!v) continue;
		const field = m.fields[k];
		const rel = m.relations[k];
		if (k === "_count") out[k] = countsOf(m, state, row, v);
		else if (field) out[k] = outOf(field, row[k]);
		else if (rel) out[k] = relationOf(state, rel, row, v);
		else throw new Unsupported(`a select of ${m.name}.${k}`);
	}
	return out;
}

const chosen = (spec: unknown) =>
	Object.entries(spec as Args)
		.filter(([, v]) => v)
		.map(([k]) => k);

function sumOf(m: Model, k: string, values: unknown[]): unknown {
	if (values.length === 0) return null;
	// The 40-digit domain Decimal: numeric sums are exact.
	const sum = values.reduce<InstanceType<typeof Dec>>(
		(s, v) => s.plus(String(v)),
		new Dec(0),
	);
	const type = m.fields[k]?.type;
	if (type === "Decimal") return new Prisma.Decimal(sum.toFixed());
	return type === "BigInt" ? BigInt(sum.toFixed()) : sum.toNumber();
}

/** `_count`, `_sum`, `_min` and `_max` over rows. */
export function aggregate(m: Model, rows: Row[], args: Args): Row {
	if (args._avg) throw new Unsupported("_avg");
	const out: Row = {};
	const valuesOf = (k: string) => {
		if (!m.fields[k]) throw new Unsupported(`an aggregate of ${m.name}.${k}`);
		return rows.map((r) => r[k]).filter((v) => v !== null);
	};
	const each = (spec: unknown, read: (k: string) => unknown) =>
		Object.fromEntries(chosen(spec).map((k) => [k, read(k)]));
	const furthest = (k: string, sign: 1 | -1) => {
		const [first = null, ...rest] = valuesOf(k);
		return rest.reduce(
			(a, b) => (compare(b, a) * sign > 0 ? b : a),
			first as unknown,
		);
	};
	if (args._count)
		out._count =
			args._count === true
				? rows.length
				: each(args._count, (k) =>
						k === "_all" ? rows.length : valuesOf(k).length,
					);
	if (args._sum) out._sum = each(args._sum, (k) => sumOf(m, k, valuesOf(k)));
	if (args._min) out._min = each(args._min, (k) => furthest(k, -1));
	if (args._max) out._max = each(args._max, (k) => furthest(k, 1));
	return out;
}

type Group = { values: Row; rows: Row[] };

function groupOrders(m: Model, orderBy: unknown): Cmp<Group>[] {
	return listOf<Args>(orderBy as Args | Args[] | undefined).flatMap((o) =>
		Object.entries(o).map(([k, spec]) => {
			if (!k.startsWith("_")) return orderOne((g: Group) => g.values[k], spec);
			const [field, sort] = Object.entries(spec as Args)[0] as [
				string,
				unknown,
			];
			return orderOne(
				(g: Group) =>
					(aggregate(m, g.rows, { [k]: { [field]: true } })[k] as Row)[field],
				sort,
			);
		}),
	);
}

export function groupBy(m: Model, state: State, args: Args): Row[] {
	if (args.having) throw new Unsupported("having");
	const by = listOf(args.by as string | string[]);
	const groups = new Map<string, Group>();
	for (const r of select(state, m, args.where as Where | undefined)) {
		const k = groupKey(r, by);
		const group = groups.get(k);
		if (group) group.rows.push(r);
		else
			groups.set(k, {
				values: Object.fromEntries(by.map((f) => [f, r[f]])),
				rows: [r],
			});
	}
	const sorted = [...groups.values()].sort(byAll(groupOrders(m, args.orderBy)));
	const from = (args.skip as number | undefined) ?? 0;
	const take = args.take as number | undefined;
	return sorted
		.slice(from, take === undefined ? undefined : from + take)
		.map((g) => ({ ...g.values, ...aggregate(m, g.rows, args) }));
}
