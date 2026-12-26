/** The Prisma-shaped client: one object of operations a model, over a view. */
import { listOf, type State, select, type Where } from "./filter";
import {
	FILE_MODELS,
	invalid,
	MODELS,
	type Model,
	notFound,
	type Row,
	Unsupported,
} from "./model";
import { type Args, aggregate, groupBy, page, project } from "./read";
import type { View } from "./view";

export interface Access {
	/** The view a read sees. */
	view(): View;
	/** Runs a write; outside a transaction it commits on its own. */
	write<T>(run: (view: View) => T): T;
}

function assertUniqueWhere(m: Model, where: Where | undefined): Where {
	const names = m.uniques.some((u) =>
		u.fields.length === 1
			? where?.[u.fields[0] as string] !== undefined
			: where?.[u.name] !== undefined,
	);
	if (!where || !names) throw invalid(`${m.name} needs a unique where`);
	return where;
}

const idOf = (m: Model, row: Row): Where =>
	Object.fromEntries(m.id.map((f) => [f, row[f]]));

type Operation = (args: Args) => unknown;

function reads(m: Model, { view }: Access): Record<string, Operation> {
	const found = (s: State, args: Args) =>
		page(m, s, select(s, m, args.where as Where | undefined), args);
	const findMany = (args: Args = {}) => {
		const s = view().state;
		return found(s, args).map((r) => project(m, s, r, args));
	};
	const findFirst = (args: Args = {}) =>
		findMany({ ...args, take: 1 })[0] ?? null;
	const findUnique = (args: Args) => {
		const v = view();
		const row = v.one(m, assertUniqueWhere(m, args.where as Where));
		return row ? project(m, v.state, row, args) : null;
	};
	const orThrow = (row: Row | null) => {
		if (!row) throw notFound(m);
		return row;
	};
	return {
		findMany,
		findFirst,
		findUnique,
		findFirstOrThrow: (args) => orThrow(findFirst(args)),
		findUniqueOrThrow: (args) => orThrow(findUnique(args)),
		count: (args = {}) => {
			const rows = found(view().state, args);
			return args.select
				? aggregate(m, rows, { _count: args.select })._count
				: rows.length;
		},
		aggregate: (args) => aggregate(m, found(view().state, args), args),
		groupBy: (args) => groupBy(m, view().state, args),
	};
}

function writes(m: Model, { write }: Access): Record<string, Operation> {
	/** The row as the statement and its triggers left it. */
	const answer = (v: View, row: Row, args: Args) =>
		project(m, v.state, v.one(m, idOf(m, row)) ?? row, args);
	const existing = (v: View, args: Args) => {
		const row = v.one(m, assertUniqueWhere(m, args.where as Where));
		if (!row) throw notFound(m);
		return row;
	};
	const insertAll = (args: Args) =>
		write((v) => {
			const rows = listOf<Args>(args.data as Args | Args[]);
			const made = v.statement(() =>
				rows.map((d) => v.insert(m, d, args.skipDuplicates === true)),
			);
			return { v, made: made.filter((r): r is Row => r !== null) };
		});
	const updateAll = (args: Args) =>
		write((v) => {
			const rows = select(v.state, m, args.where as Where | undefined);
			const made = v.statement(() =>
				rows.map((r) => v.update(m, r, args.data as Args)),
			);
			return { v, made };
		});
	return {
		create: (args) =>
			write((v) =>
				answer(
					v,
					v.statement(() => v.insert(m, args.data as Args)) as Row,
					args,
				),
			),
		createMany: (args) => ({ count: insertAll(args).made.length }),
		createManyAndReturn: (args) => {
			const { v, made } = insertAll(args);
			return made.map((r) => answer(v, r, args));
		},
		update: (args) =>
			write((v) => {
				const row = existing(v, args);
				const next = v.statement(() => v.update(m, row, args.data as Args));
				return answer(v, next, args);
			}),
		updateMany: (args) => ({ count: updateAll(args).made.length }),
		updateManyAndReturn: (args) => {
			const { v, made } = updateAll(args);
			return made.map((r) => answer(v, r, args));
		},
		upsert: (args) =>
			write((v) => {
				const row = v.one(m, assertUniqueWhere(m, args.where as Where));
				const next = v.statement(() =>
					row
						? v.update(m, row, args.update as Args)
						: (v.insert(m, args.create as Args) as Row),
				);
				return answer(v, next, args);
			}),
		delete: (args) =>
			write((v) => {
				const row = existing(v, args);
				const out = project(m, v.state, row, args);
				v.statement(() => v.remove(m, [row]));
				return out;
			}),
		deleteMany: (args = {}) =>
			write((v) => {
				const rows = select(v.state, m, args.where as Where | undefined);
				v.statement(() => v.remove(m, rows));
				return { count: rows.length };
			}),
	};
}

const refused = (name: string) => async () => {
	throw new Unsupported(
		`${name}: SQL belongs in a .sql.ts file with a .device.ts twin`,
	);
};

/** What a twin reads and writes beside the model calls. */
const accessOf = new WeakMap<object, Access>();

/** The view behind a client, for the `.device.ts` twin of a SQL function. */
export function deviceAccess(client: object): Access {
	const access = accessOf.get(client);
	if (!access) throw new Error("Not a device client");
	return access;
}

const memberName = (model: string) =>
	(model[0] as string).toLowerCase() + model.slice(1);

/** A client's model delegates; each operation is async, as Prisma's are. */
export function clientOver(access: Access): Record<string, unknown> {
	const client: Record<string, unknown> = Object.fromEntries(
		[...Object.values(MODELS), ...Object.values(FILE_MODELS)].map((m) => [
			memberName(m.name),
			Object.fromEntries(
				Object.entries({ ...reads(m, access), ...writes(m, access) }).map(
					([name, run]) => [name, async (args: Args) => run(args)],
				),
			),
		]),
	);
	for (const name of ["$queryRaw", "$executeRaw"]) client[name] = refused(name);
	accessOf.set(client, access);
	return client;
}
