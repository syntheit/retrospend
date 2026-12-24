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
import { dayKey } from "@retrospend/domain/time-zone";
import type { Clash, DeviceDb } from "./types";

type Row = Record<string, unknown>;
type Fields = Record<string, unknown>;
type Model = Record<string, (args: unknown) => Promise<unknown>>;
type Read = (row: Row, client: Record<string, Model>) => unknown;

interface Field {
	/** The column, or how to read it. */
	from: string | Read;
	/** A day of a time column, or a number written as text ("12.50" is "12.5"). */
	as?: "day" | "number";
	/** Leaving it out of the input changes nothing, even where the input replaces the row. */
	quiet?: true;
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
				"categoryId",
				"location",
				"description",
				"excludeFromAnalytics",
			),
			amount: number("amount"),
			date: { from: "date", as: "day" },
			rateType: { from: "rateType", quiet: true },
			customRate: number(
				(row) =>
					rateInputOf(row as Parameters<typeof rateInputOf>[0]).customRate
						?.value,
			),
			amortizeOver: {
				from: (row, client) =>
					row.isAmortizedParent
						? client.expense?.count?.({ where: { parentId: row.id } })
						: null,
			},
			expectedUpdatedAt: { from: "updatedAt", quiet: true },
		},
		together: [["amount", "currency", "date", "rateType", "customRate"]],
	},
	"accounts.update": {
		table: "AssetAccount",
		id: "id",
		replaces: true,
		fields: {
			...columns("name", "type", "currency", "isLiquid", "inBudget"),
			balance: number("balance"),
			expectedBalance: { ...number("balance"), quiet: true },
			rateType: { from: "exchangeRateType" },
			exchangeRate: number("exchangeRate"),
			interestRate: number("interestRate"),
			minimumPayment: number("minimumPayment"),
			dueDay: { from: "dueDate" },
			expectedVersion: { from: "version", quiet: true },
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
				"categoryId",
				"frequency",
				"websiteUrl",
				"paymentSource",
				"autoPay",
			),
			amount: number("amount"),
			amountMode: { from: (row) => String(row.amountMode).toLowerCase() },
			nextDueDate: { from: "nextDueDate", as: "day" },
			paused: { from: (row) => !row.isActive },
			expectedUpdatedAt: { from: "updatedAt" },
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

export const editOf = (route: readonly string[]): Edit | undefined =>
	Object.hasOwn(EDITS, route.join(".")) ? EDITS[route.join(".")] : undefined;

/** The edited row in the input's form as the database has it now, or null when it is gone. */
export async function fieldsNow(
	edit: Edit,
	db: DeviceDb,
	input: unknown,
	zone: string,
): Promise<{ fields: Fields; updatedAt?: string } | null> {
	const client = db.client as Record<string, Model>;
	const model = `${edit.table[0]?.toLowerCase()}${edit.table.slice(1)}`;
	const id = (input as Fields)[edit.id];
	const stored = await client[model]?.findUnique?.({ where: { id } });
	if (!stored) return null;
	const row: Row = toWireRow(edit.table, stored as Row);
	const fields: Fields = {};
	for (const [name, { from, as }] of Object.entries(edit.fields)) {
		const value =
			typeof from === "string" ? row[from] : await from(row, client);
		fields[name] =
			as === "day" ? dayKey(new Date(value as string), zone) : (value ?? null);
	}
	return { fields, updatedAt: row.updatedAt as string | undefined };
}

function same(field: Field | undefined, a: unknown, b: unknown): boolean {
	if ((a ?? null) === null || (b ?? null) === null)
		return (a ?? null) === (b ?? null);
	if (field?.as === "number") return dec(String(a)).eq(dec(String(b)));
	if (Array.isArray(a) && Array.isArray(b))
		return JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
	return a === b;
}

/**
 * The input to replay, given what the person saw (`base`) and what the row
 * holds now. `madeAt` against the row's `updatedAt` says which change is later;
 * a table without one keeps the order the actions reach the server in.
 */
export function rebase(
	edit: Edit,
	input: unknown,
	base: Fields,
	now: { fields: Fields; updatedAt?: string },
	madeAt: string,
): { input: Fields; clashes: Clash[] } {
	const sent = input as Fields;
	const out = { ...sent };
	const clashes: Clash[] = [];
	const grouped = new Set(edit.together?.flat());
	const groups = [
		...(edit.together ?? []),
		...Object.keys(edit.fields)
			.filter((name) => !grouped.has(name))
			.map((name) => [name]),
	];
	for (const group of groups) {
		const differs = (a: Fields, b: Fields) =>
			group.filter((f) => !same(edit.fields[f], a[f], b[f]));
		const mine = differs(sent, base).filter(
			(f) => f in sent || (edit.replaces && !edit.fields[f]?.quiet),
		);
		const theirs = differs(base, now.fields);
		if (theirs.length === 0) continue;
		if (mine.length > 0) {
			// Said in full: a part left out of the input is what the person saw.
			const whole = { ...(edit.replaces ? {} : base), ...sent };
			const both = differs(whole, now.fields);
			if (both.length === 0) continue;
			const kept = (now.updatedAt ?? "") > madeAt ? "theirs" : "mine";
			const pick = (from: Fields) =>
				Object.fromEntries(both.map((f) => [f, from[f] ?? null]));
			clashes.push({ kept, mine: pick(whole), theirs: pick(now.fields) });
			if (kept === "mine") {
				for (const f of group) if (f in whole) out[f] = whole[f];
				continue;
			}
		}
		for (const f of group) {
			if (!edit.replaces && !(f in sent)) continue;
			const value = now.fields[f] ?? null;
			if (value === null && edit.replaces) delete out[f];
			else out[f] = value;
		}
	}
	return { input: out, clashes };
}
