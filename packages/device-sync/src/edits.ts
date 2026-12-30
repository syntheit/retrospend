// Edits from two phones. An edit is replayed on whatever the newer rows are, so
// it must not carry back fields the person only happened to send along: each
// edit keeps the fields as the person saw them, and a field they did not change
// follows the row. If both phones changed a field, the later change stays and
// the person is told. This file lists, for each edit route of a sealed table,
// where an input field lives in the row; edits.test.ts holds the list to the
// contract.
import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import { toWireRow } from "@retrospend/api-contract/protection-rows";
import { rateInputOf } from "@retrospend/domain/expense-write/put-body";
import { dec } from "@retrospend/domain/precise-decimal";
import { dueInstant } from "@retrospend/domain/recurring-post/template";
import { dayKey } from "@retrospend/domain/time-zone";
import { follows } from "./derived";
import type { Clash, DeviceDb, RowChange } from "./types";

type Row = Record<string, unknown>;
type Fields = Record<string, unknown>;
type Model = Record<string, (args: unknown) => Promise<unknown>>;
type Read = (row: Row, client: Record<string, Model>, zone: string) => unknown;

interface Field {
	/** The column, or how to read it. */
	from: string | Read;
	/** A day of a time column, or a number written as text ("12.50" is "12.5"). */
	as?: "day" | "number";
	/**
	 * Leaving it out of the input changes nothing, even where the input replaces
	 * the row; or only while this other field is left out too.
	 */
	quiet?: true | string;
	/** Another field whose change makes the old value moot, so it is not filled in. */
	fits?: string;
	/** The columns of a field that is read by a function. */
	columns?: readonly string[];
	/** It moves without anyone editing it, so no time is kept for it. */
	moves?: true;
	/** The table of the row it names, or rows. One nobody here can read is said again (unread.ts). */
	names?: RecordModel;
}

export interface Edit {
	table: RecordModel;
	/** The input field that names the row. */
	id: string;
	/** The input replaces the row: a field left out is cleared. Otherwise it is left alone. */
	replaces: boolean;
	fields: Record<string, Field>;
	/** Fields that only make sense together: they are kept or followed as one. */
	together?: readonly (readonly string[])[];
}

/** The day a due time stands for: the one the domain stores as that time. */
const dueDay: Read = (row, _client, zone) => {
	const at = new Date(row.nextDueDate as string);
	const direction = row.direction as Parameters<typeof dueInstant>[1];
	const local = dayKey(at, zone);
	return (
		[at.toISOString().slice(0, 10), local].find(
			(day) => dueInstant(day, direction, zone).getTime() === at.getTime(),
		) ?? local
	);
};

const number = (from: string | Read): Field => ({ from, as: "number" });
const columns = (...names: string[]): Record<string, Field> =>
	Object.fromEntries(names.map((name) => [name, { from: name }]));

export const EDITS: Record<string, Edit> = {
	"expenses.update": {
		table: "Expense",
		id: "id",
		replaces: true,
		fields: {
			...columns(
				"title",
				"currency",
				"location",
				"description",
				"excludeFromAnalytics",
			),
			categoryId: { from: "categoryId", names: "Category" },
			amount: number("amount"),
			date: { from: "date", as: "day" },
			rateType: { from: "rateType", quiet: "customRate", fits: "currency" },
			customRate: {
				...number(
					(row) =>
						rateInputOf(row as Parameters<typeof rateInputOf>[0]).customRate
							?.value,
				),
				quiet: "rateType",
				fits: "currency",
				columns: ["homeRate"],
			},
			amortizeOver: {
				from: (row, client) =>
					row.isAmortizedParent
						? client.expense?.count?.({ where: { parentId: row.id } })
						: null,
				columns: ["isAmortizedParent"],
			},
			expectedUpdatedAt: { from: "updatedAt", quiet: true, moves: true },
		},
		together: [["amount", "currency", "date", "rateType", "customRate"]],
	},
	"accounts.update": {
		table: "AssetAccount",
		id: "id",
		replaces: true,
		fields: {
			...columns("type", "currency", "isLiquid", "inBudget"),
			name: { from: "name", quiet: true },
			balance: { ...number("balance"), quiet: true, moves: true },
			expectedBalance: { ...number("balance"), quiet: true, moves: true },
			rateType: { from: "exchangeRateType" },
			exchangeRate: number("exchangeRate"),
			interestRate: number("interestRate"),
			minimumPayment: number("minimumPayment"),
			dueDay: { from: "dueDate" },
			expectedVersion: { from: "version", quiet: true, moves: true },
		},
		// A typed balance is checked against the balance the person saw.
		together: [
			["rateType", "exchangeRate"],
			["balance", "expectedBalance"],
		],
	},
	"recurring.update": {
		table: "RecurringTemplate",
		id: "id",
		replaces: false,
		fields: {
			...columns(
				"name",
				"currency",
				"frequency",
				"websiteUrl",
				"paymentSource",
				"autoPay",
			),
			categoryId: { from: "categoryId", names: "Category" },
			amount: number("amount"),
			amountMode: {
				from: (row) => String(row.amountMode).toLowerCase(),
				columns: ["amountMode"],
			},
			nextDueDate: { from: dueDay, columns: ["nextDueDate"] },
			paused: { from: (row) => !row.isActive, columns: ["isActive"] },
			expectedUpdatedAt: { from: "updatedAt", moves: true },
		},
		together: [["amount", "currency", "amountMode"]],
	},
	"categories.update": {
		table: "Category",
		id: "id",
		replaces: false,
		fields: {
			...columns("name", "color", "icon", "excludeByDefault"),
			expectedVersion: { from: "version" },
		},
	},
	"budget.updateEnvelope": {
		table: "Envelope",
		id: "envelopeId",
		replaces: false,
		fields: {
			...columns("name", "groupId"),
			categoryIds: {
				names: "Category",
				from: async (row, client) => {
					const links = (await client.envelopeCategory?.findMany?.({
						where: { envelopeId: row.id },
					})) as { categoryId: string }[];
					return links.map((l) => l.categoryId);
				},
			},
			expectedVersion: { from: "version" },
		},
	},
};

/** The fields of an edit in the groups that are kept or followed as one. */
function groupsOf(edit: Edit): (readonly string[])[] {
	const grouped = new Set(edit.together?.flat());
	const alone = Object.keys(edit.fields).filter((name) => !grouped.has(name));
	return [...(edit.together ?? []), ...alone.map((name) => [name])];
}

const editing = (table: string) =>
	Object.values(EDITS).find((e) => e.table === table);

/** The columns a person changes through these fields. */
const columnsOf = (edit: Edit, group: readonly string[]): string[] =>
	group.flatMap((name) => {
		const { from, columns: read, moves } = edit.fields[name] as Field;
		if (moves) return [];
		return typeof from === "string" ? [from] : [...(read ?? [])];
	});

/** The columns of a table that mean something each by itself; the others of a row only fit together. */
export function aloneColumns(table: string): string[] {
	const edit = editing(table);
	if (!edit) return [];
	const together = new Set(edit.together?.flat());
	return Object.entries(edit.fields)
		.filter(([name, f]) => !together.has(name) && typeof f.from === "string")
		.flatMap(([name]) => columnsOf(edit, [name]));
}

/**
 * When a row was last changed: at all (`row`), by group of edited fields, under
 * the first field's name, and by any other column, under its own. `deleted`:
 * when the row was deleted, if it came back since. `filled`: when a save
 * changed what the person had left alone, as a rate the row did not have yet:
 * that is nobody's edit, until somebody changes the money themselves. `said`:
 * when somebody let go of a loss of this row (mend.ts, `sayDecided`). Sealed
 * beside the row: the row's own stamp says only that something changed.
 */
export type Times = Record<string, string>;
export const ROW = "row";
const DELETED = "deleted";
/** When something changed that the person had left alone. */
const FILLED = "filled";
/** The word on a loss is a version of its own, though the row is as it was. */
export const saidAt = (times: Times | undefined, at: string): Times => ({
	...times,
	said: at,
});

/** The name a column's time goes by. */
export function timeNameOf(table: string, column: string): string {
	const edit = editing(table);
	const group =
		edit && groupsOf(edit).find((g) => columnsOf(edit, g).includes(column));
	return group?.[0] ?? column;
}
/** The name of the fields a rate goes with. */
const rateNameOf = (table: string): string | undefined => {
	const edit = editing(table);
	const group =
		edit && groupsOf(edit).find((g) => g.some((f) => edit.fields[f]?.fits));
	return group?.[0];
};
/** When a column was last changed; "" when nobody noted it. */
export const timeOf = (table: string, column: string, times: Times = {}) =>
	times[timeNameOf(table, column)] ?? "";
/** When a row that is there again was deleted; "" when it was not. */
export const deletedAt = (times: Times = {}) => times[DELETED] ?? "";

/** What an action that ran at `at` makes of a row's times. A time never goes back. */
export function timesAfter(
	{ table, before, after }: RowChange,
	known: Times | undefined,
	at: string,
	leftAlone: readonly string[] = [],
): Times {
	const later = (name: string) => {
		const last = known?.[name];
		return last && last > at ? last : at;
	};
	if (!before) {
		const gone = known?.[ROW];
		// Back again: an edit made before its last one is still the older one.
		return { ...known, [ROW]: at, ...(gone ? { [DELETED]: gone } : {}) };
	}
	const times: Times = { ...known, [ROW]: later(ROW) };
	for (const column of Object.keys(after ? before : {})) {
		if (follows(table, column)) continue;
		if (JSON.stringify(before[column]) === JSON.stringify(after?.[column]))
			continue;
		const isFilled = leftAlone.includes(column);
		const name = isFilled ? FILLED : timeNameOf(table, column);
		times[name] = later(name);
		// Dated before the save that filled a rate in, it would pass for that one.
		if (name === rateNameOf(table)) delete times[FILLED];
	}
	return times;
}

export const editOf = (route: readonly string[]): Edit | undefined =>
	Object.hasOwn(EDITS, route.join(".")) ? EDITS[route.join(".")] : undefined;

/** The edited row in the input's form as the database has it now, or null when it is gone. */
export async function fieldsNow(
	edit: Edit,
	db: DeviceDb,
	input: unknown,
	zone: string,
): Promise<Fields | null> {
	const client = db.client as Record<string, Model>;
	const model = `${edit.table[0]?.toLowerCase()}${edit.table.slice(1)}`;
	const id = (input as Fields)[edit.id];
	const stored = await client[model]?.findUnique?.({ where: { id } });
	if (!stored) return null;
	const row: Row = toWireRow(edit.table, stored as Row);
	const fields: Fields = {};
	for (const [name, { from, as }] of Object.entries(edit.fields)) {
		const value =
			typeof from === "string" ? row[from] : await from(row, client, zone);
		fields[name] =
			as === "day" ? dayKey(new Date(value as string), zone) : (value ?? null);
	}
	return fields;
}

function same(field: Field | undefined, a: unknown, b: unknown): boolean {
	if ((a ?? null) === null || (b ?? null) === null)
		return (a ?? null) === (b ?? null);
	if (field?.as === "number") return dec(String(a)).eq(dec(String(b)));
	if (Array.isArray(a) && Array.isArray(b))
		return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
	return a === b;
}

/** Whether the person changed any of these fields: what they sent is not what they saw. */
function hasSaid(
	edit: Edit,
	group: readonly string[],
	sent: Fields,
	base: Fields,
): boolean {
	return group.some((name) => {
		const field = edit.fields[name];
		return says(edit, name, sent) && !same(field, sent[name], base[name]);
	});
}
/** Whether the input says anything of a field, also by leaving it out. */
function says(edit: Edit, name: string, sent: Fields): boolean {
	const quiet = edit.fields[name]?.quiet;
	const silent = quiet === true || (quiet !== undefined && !(quiet in sent));
	return name in sent || (edit.replaces && !silent);
}

/** The columns this edit changes, if it does, without the person's doing: every one that belongs to nothing they changed. */
export function leftAloneBy(
	route: readonly string[],
	input: unknown,
	base: Fields | undefined,
): string[] {
	const edit = base && editOf(route);
	return edit
		? groupsOf(edit)
				.filter((group) => !hasSaid(edit, group, input as Fields, base))
				.flatMap((group) => columnsOf(edit, group))
		: [];
}

/**
 * The input to replay, given what the person saw (`base`) and what the row
 * holds now. `madeAt` against the time of the group's last change says which is
 * later; a group without one keeps the order the actions reach the server in.
 */
export function rebase(
	edit: Edit,
	input: unknown,
	base: Fields,
	now: Fields,
	times: Times,
	madeAt: string,
): { input: Fields; clashes: Clash[] } {
	const sent = input as Fields;
	const out = { ...sent };
	const clashes: Clash[] = [];
	for (const group of groupsOf(edit)) {
		const differs = (a: Fields, b: Fields) =>
			group.filter((f) => !same(edit.fields[f], a[f], b[f]));
		if (differs(base, now).length === 0) continue;
		if (hasSaid(edit, group, sent, base)) {
			// A rate the person did not see, filled in since, is in nobody's way. One
			// they saw is: what stands there now may be somebody's choice.
			const isFilled =
				(times[FILLED] ?? "") > (times[group[0] as string] ?? "");
			const isNew = (f: string) =>
				edit.fields[f]?.fits !== undefined && (base[f] ?? null) === null;
			if (isFilled && differs(base, now).every(isNew)) continue;
			// Said in full: a part left out of the input is what the person saw.
			const whole = { ...sent };
			for (const f of group) {
				const { fits } = edit.fields[f] as Field;
				const moot =
					fits !== undefined &&
					!same(edit.fields[fits], sent[fits], base[fits]);
				if (!says(edit, f, sent) && !moot && (base[f] ?? null) !== null)
					whole[f] = base[f];
			}
			const both = differs(whole, now);
			if (both.length === 0) continue;
			const kept =
				(times[group[0] as string] ?? "") > madeAt ? "theirs" : "mine";
			const pick = (from: Fields) =>
				Object.fromEntries(both.map((f) => [f, from[f] ?? null]));
			clashes.push({ kept, mine: pick(whole), theirs: pick(now) });
			if (kept === "mine") {
				for (const f of group) if (f in whole) out[f] = whole[f];
				continue;
			}
		}
		for (const f of group) {
			const isKept = !edit.replaces || edit.fields[f]?.quiet === true;
			if (isKept && !(f in sent)) continue;
			const value = now[f] ?? null;
			if (value === null && edit.replaces) delete out[f];
			else out[f] = value;
		}
	}
	return { input: out, clashes };
}
