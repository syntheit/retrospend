/**
 * Turning protection on deletes the person's rows, and a row of somebody else
 * that names one would go with it or be emptied, for good. So it is refused.
 * The references are the inventory's: each one that the database lets another
 * person's row hold is planted in turn. The `link` columns of shared rows are
 * the exception: they are kept aside and come back at turn-off.
 */
import {
	recordSpec,
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedColumnsModel,
	type SealedModel,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sqlstateOf } from "~/server/db-contention";
import { userTransaction } from "~/server/db-tx";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { adminDb } from "../../core/__tests__/harness";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	protect,
	stage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";

vi.setConfig({ testTimeout: 600_000, hookTimeout: 240_000 });
endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

let rates: RateSeed;
let me: FullAccount;
let other: FullAccount;
let phone: Phone;
beforeAll(async () => {
	rates = await seedParityRates(30);
	me = await fullAccount(41);
	other = await fullAccount(42);
	// A balance the other person let go: their envelope, on a row both see.
	await adminDb.settlement.create({
		data: {
			fromParticipantType: "user",
			fromParticipantId: me.ledger.userId,
			toParticipantType: "user",
			toParticipantId: other.ledger.userId,
			amount: 1,
			currency: "ARS",
			kind: "FORGIVE",
			status: "FINALIZED",
		},
	});
	await addKeys(me.ledger.userId);
	phone = await newPhone(me.ledger.userId);
	await upload(phone, await exportAll(phone));
});
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

type Row = Record<string, unknown>;
type Model = SealedModel | SealedColumnsModel;
const isSealed = (name: string): name is SealedModel =>
	Object.hasOwn(SEALED_TABLES, name);
const tableOf = (model: Model) =>
	isSealed(model) ? SEALED_TABLES[model].table : SEALED_COLUMNS[model].table;
const read = (sql: string, ...values: unknown[]) =>
	adminDb.$queryRawUnsafe<Row[]>(sql, ...values);

/** A person's rows of a sealed table, as they are stored, by their key. */
const rowsOf = (model: SealedModel, { ledger }: FullAccount) => {
	const { table, owner, key }: SealedTable = SEALED_TABLES[model];
	const [column, value] = {
		user: ["userId", ledger.userId],
		creator: ["createdById", ledger.userId],
		book: ["bookId", ledger.bookId],
	}[owner] as [string, string];
	return read(
		`SELECT t.*, to_jsonb(t)::text AS "stored" FROM "${table}" t WHERE "${column}" = $1 ORDER BY ${key.map((k) => `"${k}"`).join(", ")}`,
		value,
	);
};
/** Whose a shared row is. */
const WHOSE: Partial<Record<SealedColumnsModel, string>> = {
	SharedTransaction: "createdById",
	SplitParticipant: "participantId",
	ProjectParticipant: "participantId",
	Settlement: "toParticipantId",
};
/** Rows of somebody else: the other account's, and of a shared table those the person sees. */
const theirRows = (model: Model) =>
	isSealed(model)
		? rowsOf(model, other)
		: userTransaction(adminDb, me.ledger.userId, (tx) =>
				tx.$queryRawUnsafe<Row[]>(
					`SELECT * FROM "${tableOf(model)}" WHERE "${WHOSE[model]}" <> $1 ORDER BY "id"`,
					me.ledger.userId,
				),
			);
/** Every sealed row of both people and every shared row. */
async function everything() {
	const out: Record<string, unknown> = {};
	for (const model of SEALED_MODELS)
		for (const [who, account] of Object.entries({ me, other }))
			out[`${who} ${model}`] = (await rowsOf(model, account)).map(
				(r) => r.stored,
			);
	for (const model of SEALED_COLUMNS_MODELS)
		if (model !== "User")
			out[model] = await read(
				`SELECT to_jsonb(t)::text AS "stored" FROM "${tableOf(model)}" t ORDER BY 1`,
			);
	return out;
}

type Ref = ReturnType<typeof refsOf>[number];
/** The inventory's references to a sealed row, but for the book that makes a row the account's own. */
const refsOf = (models: readonly Model[]) =>
	models.flatMap((model) =>
		Object.entries(recordSpec(model).refs).flatMap(([column, target]) =>
			isSealed(target) && target !== "BudgetBook"
				? [{ model, column, target, name: `${model}.${column}` }]
				: [],
		),
	);

/** Which rows can take a reference, where a check of their table has a say; every other row can. */
const CAN_TAKE: Readonly<Record<string, (row: Row) => boolean>> = {
	// What a leg names follows from its source.
	"AccountLeg.transferId": (row) => row.transferId !== null,
	"AccountLeg.expenseId": (row) => row.expenseId !== null,
	"Envelope.leftoverSweepToId": (row) => row.leftoverRule === "SWEEP",
	// Only one that counts by category: that is what the way back writes.
	"ProjectParticipant.budgetEnvelopeId": (row) =>
		row.budgetRouting === "CATEGORY" && row.budgetEnvelopeId === null,
};

/** What else has to change on a row for it to name one of mine, and the way back. */
const ALONG: Readonly<Record<string, [string, string]>> = {
	// A project counts through an envelope only when it says so.
	"ProjectParticipant.budgetEnvelopeId": [
		`, "budgetRouting" = 'ENVELOPE'`,
		`, "budgetRouting" = 'CATEGORY'`,
	],
	// Both accounts have a snapshot of the same days.
	"AssetSnapshot.accountId": [
		`, "date" = "date" + interval '1 hour'`,
		`, "date" = "date" - interval '1 hour'`,
	],
};

/** My rows that a column can name: all of them, but where it is unique only those that no row names there yet. */
async function nameable({ model, column, target }: Ref) {
	const table = tableOf(model);
	const unique = await read(
		`SELECT 1 FROM pg_index i
		 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
		 WHERE i.indrelid = $1::regclass AND i.indisunique AND i.indnkeyatts = 1 AND a.attname = $2`,
		`"${table}"`,
		column,
	);
	const taken = new Set(
		unique.length > 0
			? (await read(`SELECT "${column}" AS "id" FROM "${table}"`)).map(
					(r) => r.id,
				)
			: [],
	);
	return (await rowsOf(target, me)).filter((r) => !taken.has(r.id));
}
/** Rows of the other person that can take the reference. */
const takers = async ({ model, name }: Ref) =>
	(await theirRows(model)).filter(CAN_TAKE[name] ?? (() => true));

/**
 * Has the first row of the other person that can take it name the first of
 * mine that it can name, both by their keys. Null when the foreign key ties the row to one of
 * their own book; any other refusal is a mistake in the lists above.
 */
async function plant(ref: Ref) {
	const { model, column, name } = ref;
	const { key } = recordSpec(model);
	const [along, back] = ALONG[name] ?? ["", ""];
	const [mine] = await nameable(ref);
	const [row] = await takers(ref);
	if (!mine || !row) throw new Error(`${name}: no row that can take it`);
	const set = (value: unknown, more: string, at: Row) =>
		adminDb.$executeRawUnsafe(
			`UPDATE "${tableOf(model)}" SET "${column}" = $1${more}
			 WHERE ${key.map((k, i) => `"${k}" = $${i + 2}`).join(" AND ")}`,
			value,
			...key.map((k) => at[k]),
		);
	try {
		await set(mine.id, along, row);
	} catch (error) {
		if (sqlstateOf(error) === "23503") return null;
		throw error;
	}
	const now = key.includes(column) ? { ...row, [column]: mine.id } : row;
	return { id: String(mine.id), undo: () => set(row[column], back, now) };
}

it("is refused for every reference another person's row can hold, and changes neither person's rows", async () => {
	const { userId } = me.ledger;
	const members = SEALED_COLUMNS_MODELS.filter(
		(m) => SEALED_COLUMNS[m].rows === "member",
	);
	const held: string[] = [];
	const notHeld: string[] = [];
	for (const ref of refsOf([...SEALED_MODELS, ...members])) {
		const planted = await plant(ref);
		if (!planted) {
			notHeld.push(ref.name);
			continue;
		}
		held.push(ref.name);
		const before = await everything();
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const res = await turnOn(phone, await digest(await exportAll(phone)));
		const logged = log.mock.calls.flat().join("\n");
		log.mockRestore();
		const body = await res.text();
		expect.soft(res.status, `${ref.name}: ${body}`).toBe(400);
		expect.soft(JSON.parse(body), ref.name).toMatchObject({
			reason: "rows_invalid",
		});
		expect.soft(JSON.parse(body), ref.name).not.toHaveProperty("rows");
		expect
			.soft(logged, ref.name)
			.toBe(
				`[protection] rows outside the account name its rows: ${ref.model}`,
			);
		expect.soft(await everything(), ref.name).toEqual(before);
		const user = await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		});
		// Nothing is left to ask about once it went through.
		expect(user, ref.name).toEqual({ protectionState: "OFF" });
		await planted.undo();
	}
	// Those whose foreign key has the book in it: only a row of that book fits.
	const tied = await read(`
		SELECT f.relname AS "table", a.attname::text AS "column" FROM pg_constraint c
		JOIN pg_class f ON f.oid = c.conrelid
		JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
		WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 2`);
	expect(
		notHeld
			.map((name) => name.split("."))
			.map(([model, column]) => `${tableOf(model as Model)}.${column}`)
			.sort(),
	).toEqual(tied.map((t) => `${t.table}.${t.column}`).sort());
	expect(held.length).toBeGreaterThan(20);
});

it("goes through beside a shared row of somebody else that the person sees and that names a category or an envelope, and gives the link back at turn-off", async () => {
	const links = refsOf(
		SEALED_COLUMNS_MODELS.filter((m) => SEALED_COLUMNS[m].rows === "link"),
	);
	const planted: (Ref & { id: string })[] = [];
	for (const ref of links) {
		const at = await plant(ref);
		if (!at) throw new Error(ref.name);
		planted.push({ ...ref, id: at.id });
	}
	const naming = async () => {
		const out: Record<string, unknown[]> = {};
		for (const { model, column, id, name } of planted)
			out[name] = await read(
				`SELECT "id" FROM "${tableOf(model)}" WHERE "${column}" = $1 ORDER BY 1`,
				id,
			);
		return out;
	};
	const before = await naming();
	expect(Object.keys(before)).toEqual(
		expect.arrayContaining([
			"SharedTransaction.categoryId",
			"SplitParticipant.categoryId",
		]),
	);
	const rows = await protect(phone);
	expect(Object.values(await naming()).flat()).toEqual([]);
	await stage(phone, rows);
	expect((await turnOff(phone, rows)).status).toBe(200);
	expect(await naming()).toEqual(before);
});
