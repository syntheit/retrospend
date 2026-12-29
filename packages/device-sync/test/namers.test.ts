/**
 * Whoever uses a row is found (src/namers.ts). The cases are read from the
 * inventory and from the ids without a foreign key, never from the lookup: a
 * column that names a row and is not asked for would let an undo take out what
 * somebody uses.
 */
import {
	RECORD_MODELS,
	type RecordModel,
	recordSpec,
	SEALED_FILE_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import { ROW_IDS } from "@retrospend/api-contract/protection-row-ids";
import { expect, it } from "vitest";
import { type Table, type Tables, tablesOf } from "../src/keep-tables";
import { usersOf } from "../src/namers";
import { newDeviceDb } from "./fake-db";

/** The two that the app makes again, by the plan and not by the list the lookup reads. */
const MADE_AGAIN = ["MonthClose", "BudgetRowValue"];
const onPhone = RECORD_MODELS.filter(
	(table) => !(SEALED_FILE_MODELS as readonly string[]).includes(table),
);
const TARGET = "the-row";

/** A value of a column with the id at this path. */
function at(path: string): unknown {
	const [step, ...rest] = path.match(/[^.[\]]+|\[\]/g) ?? [];
	if (step === undefined) return TARGET;
	const inner = at(rest.join("."));
	if (step === "[]") return [inner];
	return step === "{}" ? { [TARGET]: true } : { [step]: inner };
}
interface Case {
	table: RecordModel;
	column: string;
	to: string;
	value: unknown;
	isUse: boolean;
}
const byKey = onPhone.flatMap((table): Case[] =>
	Object.entries(recordSpec(table).refs).flatMap(([column, to]) =>
		to === "User" || to === "ExchangeRate"
			? []
			: [
					{
						table,
						column,
						to,
						value: TARGET,
						isUse: !MADE_AGAIN.includes(table),
					},
				],
	),
);
const byPath = Object.entries(ROW_IDS).flatMap(
	([name, { paths, history, preference, undoCopy }]): Case[] => {
		const [table, column] = name.split(".") as [RecordModel, string];
		return Object.entries(paths).flatMap(([path, target]) =>
			[target].flat().map((to) => ({
				table,
				column,
				to,
				value: at(path),
				isUse: !history && !preference && !undoCopy,
			})),
		);
	},
);

it("covers both kinds", () => {
	expect(byKey.length).toBeGreaterThan(50);
	expect(byPath.filter(({ isUse }) => isUse).length).toBeGreaterThan(15);
	expect(byPath.filter(({ isUse }) => !isUse).length).toBeGreaterThan(20);
});

it.each([...byKey, ...byPath])(
	"$table $column names $to: a use is $isUse",
	async ({ table, column, to, value, isUse }) => {
		const { key, columns } = recordSpec(table);
		const row = {
			...Object.fromEntries(Object.keys(columns).map((c) => [c, null])),
			...Object.fromEntries(key.map((c) => [c, "user-of-it"])),
			[column]: value,
		};
		type Where = { OR?: Record<string, { in: string[] }>[] };
		/** The one row there is, asked for as the database is. */
		const all = async (of: string, { OR }: Where) =>
			of === table &&
			(!OR ||
				OR.some((one) =>
					Object.entries(one).some(([c, ids]) =>
						(ids.in as unknown[]).includes((row as never)[c]),
					),
				))
				? [row]
				: [];
		const tables = { all } as unknown as Tables;
		const users = await usersOf(tables, [{ table: to, rowId: TARGET }]);
		expect([...users.keys()].length > 0).toBe(isUse);
	},
);

it("the picture of an account does not hold on to it, and every other table can be asked", async () => {
	const tables = tablesOf(newDeviceDb());
	for (const table of onPhone)
		expect(await tables.all(table as Table, {})).toEqual([]);
	const picture = { accountId: TARGET, image: "" };
	const db = newDeviceDb();
	db.load([{ table: "AccountPicture", id: TARGET, row: picture }]);
	const account = { table: "AssetAccount", rowId: TARGET };
	expect((await usersOf(tablesOf(db), [account])).size).toBe(0);
});
