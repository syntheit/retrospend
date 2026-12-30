/** What the database deletes along with a row that a Keep, or the undo of one, takes out. */
import {
	RECORD_MODELS,
	type RecordModel,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { CHECKS } from "../../device-db/src/constraints";
import { isAsWanted, keepRows } from "../src/keep";
import type { Row } from "../src/keep-tables";
import { rowIdOf } from "../src/records";
import type { SetAsideRow } from "../src/types";
import type { Undoing } from "../src/undo-keep";
import { newDeviceDb, wholeRow } from "./fake-db";
import { memoryBackend } from "./memory-vault";
import { newWorld, type SealedRow } from "./world";

const BUDGET: readonly string[] = ["BudgetBook", "Envelope", "BudgetMovement"];
/** The person's rows in a database, and a run that takes some of them out. */
async function opened(
	more: (id: Record<string, string>) => SealedRow[] = () => [],
) {
	const w = await newWorld(await memoryBackend());
	const all = [...w.rows, ...more(w.id)];
	const db = newDeviceDb();
	db.load(w.shared);
	db.load(all.map(({ table, row }) => ({ table, id: "", row })));
	const client = db.client as unknown as PrismaClient;
	/** `what`: tables, or ids of rows. */
	const out = (what: readonly string[], how: { isUndo?: true }) => {
		const rows = all
			.filter(({ table, row }) => what.some((x) => x === table || x === row.id))
			.map(
				({ table, row }): SetAsideRow => ({
					record: `${table}:${row.id}`,
					table: table as RecordModel,
					rowId: rowIdOf(table as RecordModel, row as WireRow),
					change: "removed",
					mine: null,
					was: row,
					madeAt: [],
				}),
			);
		const input = { rows, parents: [], ...how };
		return keepRows(db, input, "2026-12-26T00:00:00.000Z", {
			isUnknown: () => false,
			move: async () => ({ ok: true, value: null }),
			undoing: { isChosen: () => false, isIncomplete: false },
		}).then(({ outcome }) => outcome);
	};
	return { w, db, client, out };
}
const USED = { ok: false, error: { code: "still_used" } };

describe("taking rows out", () => {
	it.each([
		["an undo", { isUndo: true }],
		["a kept deletion", {}],
	] as const)(
		"%s takes a whole budget out, with what the app made of it since",
		async (_, how) => {
			const { w, client, out } = await opened();
			const bookId = w.id.book as string;
			await client.budgetRowValue.create({
				data: { bookId, key: "k", minor: 5n, approximate: false },
			});
			await client.monthClose.create({
				data: { bookId, month: 202611, summary: {} },
			});
			expect(await out(BUDGET, how)).toMatchObject({ ok: true });
			expect(await client.budgetBook.count()).toBe(0);
			expect(await client.monthClose.count()).toBe(0);
		},
	);

	it("an undo takes nothing along that somebody made: a link, or an envelope", async () => {
		const { w, client, out } = await opened();
		expect(await out(["BudgetBook"], { isUndo: true })).toMatchObject(USED);
		await client.envelopeCategory.create({
			data: {
				bookId: w.id.book as string,
				envelopeId: w.id.food as string,
				categoryId: w.id.red as string,
			},
		});
		expect(await out(["Category"], { isUndo: true })).toMatchObject(USED);
		expect(await client.envelope.count()).toBe(2);
		expect(await client.category.count()).toBe(2);
	});

	it("a lost deletion of a group and its main envelope is kept, though each names the other, and not once one of them was changed", async () => {
		const at = "2026-12-24T00:00:00.000Z";
		for (const isChanged of [false, true]) {
			const { client, out } = await opened(({ book }) => {
				const more = {
					bookId: book,
					sortOrder: 1,
					createdAt: at,
					updatedAt: at,
				};
				const group = { id: "group", name: "Needs", mainEnvelopeId: "jar" };
				const jar = { id: "jar", name: "Food", groupId: "group" };
				return [
					wholeRow("EnvelopeGroup", { ...group, ...more }),
					wholeRow("Envelope", { ...jar, ...more }),
				];
			});
			const where = { id: "group" };
			if (isChanged)
				await client.envelopeGroup.update({ where, data: { name: "Fun" } });
			expect(await out(["group", "jar"], {})).toMatchObject(
				isChanged
					? { ok: false, error: { code: "changed_since" } }
					: { ok: true },
			);
			const left = [
				await client.envelopeGroup.count({ where }),
				await client.envelope.count({ where: { id: "jar" } }),
			];
			expect(left).toEqual(isChanged ? [1, 1] : [0, 0]);
		}
	});

	it("a lost deletion that is kept takes along what it took the first time", async () => {
		const { w, client, out } = await opened();
		await client.envelopeCategory.create({
			data: {
				bookId: w.id.book as string,
				envelopeId: w.id.food as string,
				categoryId: w.id.red as string,
			},
		});
		expect(await out(["Category"], {})).toMatchObject({ ok: true });
		expect(await client.category.count()).toBe(0);
		expect(await client.envelopeCategory.count()).toBe(0);
	});
});

it("a check of the database that ties a column which may name a row to another is known to what empties it", () => {
	const tied = CHECKS.flatMap(({ model, name, definition }) => {
		if (!(RECORD_MODELS as readonly string[]).includes(model)) return [];
		const { columns, refs } = recordSpec(model as RecordModel);
		const optional = Object.keys(refs).filter((c) => columns[c]?.endsWith("?"));
		return optional.some((c) => definition.includes(`"${c}"`)) ? [name] : [];
	});
	// Nothing that a leg, a movement or a share of a project names can name it, so
	// none of theirs is ever left empty; what an envelope sweeps to is.
	expect(tied.sort()).toEqual([
		"account_leg_source_check",
		"budget_movement_distinct_check",
		"budget_movement_side_check",
		"envelope_sweep_check",
		"project_participant_budget_envelope_check",
	]);
});

describe("what came along and is no bystander", () => {
	const at = "2026-12-24T00:00:00.000Z";
	const TOKEN = {
		"a group and its main envelope": ["group", "jar"],
		"a group, its main envelope and one that swaps leftovers with that": [
			"group",
			"jar",
			"spare",
		],
		"a leg and its expense": ["leg", "taxi"],
	} as const;
	/** Both are there, and only the first was chosen. */
	async function undoing(
		[chosen, ...came]: readonly string[],
		more: Partial<Undoing>,
		renames = false,
	) {
		const { w, db, client } = await opened();
		const { book, cash, lunch } = w.id;
		const [stamps, time] = [
			{ createdAt: at, updatedAt: at },
			{ createdAt: at },
		];
		const own = w.rows.find((r) => r.row.id === lunch)?.row;
		const of = { bookId: book, name: "Name", sortOrder: 1, ...stamps };
		const money = { userId: w.userId, currency: "ARS", amount: "-100" };
		const all: Record<string, { table: string; row: Row }> = {
			group: wholeRow("EnvelopeGroup", {
				id: "group",
				...of,
				mainEnvelopeId: "jar",
			}),
			jar: wholeRow("Envelope", {
				id: "jar",
				...of,
				groupId: "group",
				...(came.includes("spare") && {
					leftoverRule: "SWEEP",
					leftoverSweepToId: "spare",
				}),
			}),
			spare: wholeRow("Envelope", {
				id: "spare",
				...of,
				leftoverRule: "SWEEP",
				leftoverSweepToId: "jar",
			}),
			taxi: { table: "Expense", row: { ...own, id: "taxi" } as Row },
			leg: wholeRow("AccountLeg", {
				id: "leg",
				...money,
				...time,
				accountId: cash,
				expenseId: "taxi",
				countedUnits: "0",
				source: "INCOME",
				date: at,
			}),
		};
		const rows = [chosen as string, ...came].map((name): SetAsideRow => {
			const { table, row: was } = all[name] as (typeof all)[string];
			const base = { record: name, table: table as RecordModel, rowId: name };
			const brought = came.includes(name) && { brought: true as const };
			return {
				...base,
				change: "removed",
				mine: null,
				was,
				madeAt: [],
				...brought,
			};
		});
		const put = rows.map((r) => ({
			table: r.table,
			id: "",
			row: r.was as Row,
		}));
		db.load(put);
		if (renames)
			await client.envelope.update({
				where: { id: "jar" },
				data: { name: "Jar" },
			});
		const { outcome } = await keepRows(
			db,
			{ rows, parents: [], isUndo: true },
			at,
			{
				isUnknown: () => false,
				move: async () => ({ ok: true, value: null }),
				undoing: { isChosen: () => false, isIncomplete: false, ...more },
			},
		);
		const left = await Promise.all([
			client.envelopeGroup.count({ where: { id: "group" } }),
			client.envelope.count({ where: { id: { in: ["jar", "spare"] } } }),
			client.expense.count({ where: { id: "taxi" } }),
			client.accountLeg.count({ where: { id: "leg" } }),
		]);
		return [
			outcome.ok ? "ok" : outcome.error.code,
			left.reduce((a, b) => a + b),
		];
	}

	it.each(Object.entries(TOKEN))(
		"%s: it goes also while records are missing, or when the run that listed did not see it",
		async (_, names) => {
			expect(await undoing(names, {})).toEqual(["ok", 0]);
			expect(await undoing(names, { isIncomplete: true })).toEqual(["ok", 0]);
			expect(await undoing(names, { took: [] })).toEqual(["ok", 0]);
		},
	);

	it("one that somebody changed refuses the undo, and one that another Keep has as chosen stays with that", async () => {
		const { "a group and its main envelope": group } = TOKEN;
		const { "a leg and its expense": leg } = TOKEN;
		expect(await undoing(group, {}, true)).toEqual(["changed_since", 2]);
		const isChosen = (name: string) => /:(jar|taxi)$/.test(name);
		expect(await undoing(group, { isChosen })).toEqual(["still_used", 2]);
		expect(await undoing(leg, { isChosen })).toEqual(["ok", 1]);
	});
});

it("the money of a lost leg goes in once: not beside the leg an undo wrote for the same entry, and not beside one of other money", async () => {
	const { w, db, client } = await opened();
	const { cash, bank, lunch } = w.id;
	const at = "2026-12-24T00:00:00.000Z";
	const one = {
		userId: w.userId,
		currency: "ARS",
		date: at,
		createdAt: at,
		countedUnits: "0",
	};
	const leg = (id: string, more: Row): Row => ({
		...wholeRow("AccountLeg", { id, ...one, ...more }).row,
	});
	const keep = (mine: Row) => {
		const rowId = String(mine.id);
		const row = { record: "r", table: "AccountLeg" as const, rowId };
		const rows = [
			{ ...row, change: "added" as const, mine, was: null, madeAt: [] },
		];
		return keepRows(db, { rows, parents: [] }, at, {
			isUnknown: () => false,
			move: async () => ({ ok: true, value: null }),
			undoing: { isChosen: () => false, isIncomplete: false },
		}).then(({ outcome }) => outcome);
	};
	const balance = async (id: string | undefined) =>
		(
			await client.assetAccount.findUniqueOrThrow({ where: { id } })
		).balance.toFixed();
	const pay = { expenseId: lunch, accountId: cash, source: "INCOME" };
	const create = (row: Row) =>
		client.accountLeg.create({
			data: { ...row, date: new Date(at), createdAt: new Date(at) } as never,
		});
	// By hand: cash 1000 and 500 of the income is 1500, whoever keeps what.
	await create(leg("new", { ...pay, amount: "500" }));
	expect(await keep(leg("old", { ...pay, amount: "500.00" }))).toMatchObject({
		ok: true,
	});
	expect(await balance(cash)).toBe("1500");
	expect(await client.accountLeg.count()).toBe(1);
	for (const more of [{ amount: "400" }, { accountId: bank, amount: "500" }])
		expect(await keep(leg("old", { ...pay, ...more }))).toMatchObject({
			ok: false,
			error: { code: "changed_since" },
		});
	expect([await balance(cash), await balance(bank)]).toEqual(["1500", "1000"]);
	// A leg of the same money for something else is no twin.
	const typed = { accountId: bank, source: "BALANCE_UPDATE", amount: "7" };
	await create(leg("typed", typed));
	const before = Number(await balance(bank));
	expect(await keep(leg("other", typed))).toMatchObject({ ok: true });
	expect(Number(await balance(bank))).toBe(before + 7);
	// Each side of a transfer and its fee is a leg of its own.
	const move = { kind: "TRANSFER", fromCurrency: "ARS", toCurrency: "ARS" };
	await client.transfer.create({
		data: {
			id: "move",
			userId: w.userId,
			...move,
			date: new Date(at),
			fromAccountId: cash,
			fromAmount: "50",
			toAccountId: bank,
			toAmount: "50",
		} as never,
	});
	const side = { transferId: "move", source: "TRANSFER" };
	await create(leg("from", { ...side, accountId: cash, amount: "-50" }));
	expect(
		await keep(leg("to", { ...side, accountId: bank, amount: "50" })),
	).toMatchObject({ ok: true });
	expect(await client.accountLeg.count({ where: { id: "to" } })).toBe(1);
	expect(
		await keep(leg("from2", { ...side, accountId: cash, amount: "-50" })),
	).toMatchObject({ ok: true });
	expect(await client.accountLeg.count({ where: { id: "from2" } })).toBe(0);
});

it("rows are as a choice wants them when each it is about is there, changed or gone, whatever only came along", async () => {
	const { w, db } = await opened();
	const lunch = w.rows.find((r) => r.row.id === w.id.lunch)?.row as object;
	const about = (
		change: SetAsideRow["change"],
		id: string | undefined,
		more: Partial<SetAsideRow> = {},
	): SetAsideRow => {
		const row = { ...lunch, id };
		const sides = { mine: change === "removed" ? null : row, was: row };
		const base = { record: "r", table: "Expense" as const, rowId: `${id}` };
		return { ...base, change, ...sides, madeAt: [], ...more };
	};
	let hadSeen = false;
	const is = (...rows: SetAsideRow[]) =>
		isAsWanted(db, { rows, parents: [] }, () => hadSeen);
	const { lunch: here } = w.id;
	expect(await is(about("added", here), about("removed", "gone"))).toBe(true);
	expect(await is(about("added", here), about("added", "gone"))).toBe(false);
	expect(await is(about("removed", here))).toBe(false);
	// Another phone kept an older version of it, or one of somebody who saw this one.
	const other = about("added", here, { mine: { ...lunch, title: "Dinner" } });
	expect(await is(other)).toBe(false);
	hadSeen = true;
	expect(await is(other)).toBe(true);
	hadSeen = false;
	const edited = (title: string) =>
		about("edited", here, {
			mine: { ...lunch, title },
			columns: ["title"],
		});
	expect(await is(edited("Lunch"))).toBe(true);
	expect(await is(edited("Dinner"))).toBe(false);
	expect(await is(about("added", "gone", { brought: true }))).toBe(true);
	const close = { table: "MonthClose" as const, mine: { id: "november" } };
	expect(await is(about("added", "november", close))).toBe(true);
});
