// What a write does about a row nobody here can read, when an entry it works on
// names it: a category whose record is damaged is unknown, not gone. A screen
// shows none in its place, so a write that says none says nothing of it, and
// only another one the person picks takes its place.
//
// The handlers are the server's, where a row that is not there is gone: they
// refuse a write that names it, and an undo leaves it off. So for the length of
// a run a row stands in for it, which is in no change and in no answer but by
// its id.
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import type { Edit } from "./edits";
import type { DeviceDb, FullRow, RowChange } from "./types";

type Row = FullRow["row"];
type Fields = Record<string, unknown>;
export type IsLost = (table: string, id: string) => Promise<boolean>;

/** A row an entry named, and which way the money of that entry goes: a category is for one of the two. */
export interface Named {
	table: "Category" | "RecurringTemplate";
	id: string;
	isIncome: boolean;
}

/** The columns of an entry that name such a row. Any other it has, no write leaves out. */
const NAMED_BY: Readonly<
	Record<string, readonly (readonly [string, Named["table"]])[]>
> = {
	Expense: [
		["categoryId", "Category"],
		["recurringTemplateId", "RecurringTemplate"],
	],
	RecurringTemplate: [["categoryId", "Category"]],
	SharedTransaction: [["categoryId", "Category"]],
};

const namedIn = (table: string, row: Row): Named[] =>
	(NAMED_BY[table] ?? []).flatMap(([column, named]) =>
		row[column]
			? [
					{
						table: named,
						id: String(row[column]),
						isIncome: row.direction === "IN",
					},
				]
			: [],
	);

/** What the rows named that an action deleted, or took the name out of. Its undo puts the names back. */
export function namesTakenBy(
	changes: readonly RowChange[],
): Named[] | undefined {
	const taken = new Map<string, Named>();
	for (const { table, before, after } of changes) {
		const still = new Set(after ? namedIn(table, after).map((n) => n.id) : []);
		for (const name of before ? namedIn(table, before) : [])
			if (!still.has(name.id)) taken.set(`${name.table}:${name.id}`, name);
	}
	return taken.size > 0 ? [...taken.values()] : undefined;
}

/** What a close says of its month: any of these is a figure made from every row. That the person saw it is not. */
const FIGURES = ["summary", "checkpoint", "recalc", "revision"] as const;

/**
 * Whether a run closed a month, or made the figures of a closed one again. The
 * handlers do that by themselves, before they change anything of a budget.
 */
export const makesMonthFigures = (changes: readonly RowChange[]): boolean =>
	changes.some(
		({ table, before, after }) =>
			table === "MonthClose" &&
			!!after &&
			FIGURES.some(
				(column) =>
					JSON.stringify(before?.[column]) !== JSON.stringify(after[column]),
			),
	);

const listOf = (value: unknown): string[] =>
	(Array.isArray(value) ? value : [value]).filter(
		(id): id is string => typeof id === "string",
	);

/** The input of an edit, with what the row (`now`) names and nobody here can read said again where it says none. */
export async function sayingUnread(
	edit: Edit,
	input: unknown,
	now: Fields,
	isLost: IsLost,
): Promise<unknown> {
	const said = { ...(input as Fields) };
	for (const [name, { names }] of Object.entries(edit.fields)) {
		if (!names || (!(name in said) && !edit.replaces)) continue;
		const unread: string[] = [];
		for (const id of listOf(now[name]))
			if (await isLost(names, id)) unread.push(id);
		if (unread.length === 0) continue;
		if (Array.isArray(now[name]))
			said[name] = [...new Set([...listOf(said[name]), ...unread])];
		else said[name] ??= unread[0];
	}
	return said;
}

/** Every text in an input: the ids of the rows it is about are among them. */
export const textsIn = (value: unknown): string[] =>
	typeof value === "string"
		? [value]
		: value && typeof value === "object"
			? Object.values(value).flatMap(textsIn)
			: [];

const clientOf = (db: DeviceDb) => db.client as Record<string, Model>;
type Model = Record<string, (args: unknown) => Promise<unknown>>;
/** The categories named by the rows an input is about. */
async function namedByRowsOf(db: DeviceDb, input: unknown): Promise<Named[]> {
	const client = clientOf(db);
	const ids = { in: textsIn(input) };
	if (ids.in.length === 0) return [];
	const find = async (model: string, where: Fields) =>
		((await client[model]?.findMany?.({ where })) ?? []) as Row[];
	const links = await find("envelopeCategory", { envelopeId: ids });
	return [
		...(await find("expense", { id: ids })).flatMap((r) =>
			namedIn("Expense", r),
		),
		...(await find("recurringTemplate", { id: ids })).flatMap((r) =>
			namedIn("RecurringTemplate", r),
		),
		...(await find("sharedTransaction", { id: ids })).flatMap((r) =>
			namedIn("SharedTransaction", r),
		),
		...links.map(
			(link): Named => ({
				table: "Category",
				id: String(link.categoryId),
				isIncome: false,
			}),
		),
		// A recurring expense that cannot be read is not stood in for here: a write
		// that works on it would go by a due date nobody knows.
	].filter(({ table }) => table === "Category");
}

/** The category an entry names, when nobody here can read it. */
export async function unreadCategoryOf(
	db: DeviceDb,
	model: "expense" | "sharedTransaction",
	id: string,
	isLost: IsLost,
): Promise<string | null> {
	const row = (await clientOf(db)[model]?.findUnique?.({
		where: { id },
	})) as Row | null;
	const named = row?.categoryId;
	return typeof named === "string" && (await isLost("Category", named))
		? named
		: null;
}

const STAMP = "1970-01-01T00:00:00.000Z";
/** A row with nothing in it but what a check of the handlers asks for. */
const standIn = ({ table, id, isIncome }: Named, userId: string): FullRow => ({
	table,
	id,
	row: (table === "Category"
		? {
				id,
				userId,
				name: "",
				color: "blue",
				icon: null,
				isFixed: false,
				excludeByDefault: false,
				kind: isIncome ? "INCOME" : "EXPENSE",
				version: 0,
			}
		: {
				id,
				userId,
				name: "",
				amount: "0",
				currency: "USD",
				categoryId: null,
				direction: isIncome ? "IN" : "OUT",
				amountMode: "FIXED",
				frequency: "MONTHLY",
				nextDueDate: STAMP,
				anchorDay: null,
				websiteUrl: null,
				paymentSource: null,
				autoPay: false,
				isActive: false,
				createdAt: STAMP,
				updatedAt: STAMP,
			}) satisfies WireRow,
});

/** The rows that stand in while an action runs. `undone`: what the action it undoes took away. */
export async function standInsFor(
	db: DeviceDb,
	input: unknown,
	undone: readonly Named[] | undefined,
	userId: string,
	isLost: IsLost,
): Promise<FullRow[]> {
	const rows = new Map<string, FullRow>();
	for (const named of [...(undone ?? []), ...(await namedByRowsOf(db, input))])
		if (await isLost(named.table, named.id))
			rows.set(`${named.table}:${named.id}`, standIn(named, userId));
	return [...rows.values()];
}
