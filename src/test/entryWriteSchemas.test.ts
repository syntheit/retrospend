// Catches: a write that takes a currency or a day the rest of the app cannot
// answer. "usd" or "$" with a typed rate, or a year past 9999, was stored by a
// direct call, and then Activity over all time failed, and with it turning on
// Advanced protection. Like userTextWriteSchemas.test.ts it lists nothing it
// checks: it walks the input of every tRPC mutation and every non-GET v1 route,
// and an exception that matches nothing fails too.
//
// Not seen: a currency under a key that does not end in "currency", and rows
// read from a file, which import/prepare.ts checks (prepare.test.ts).
import {
	currencyCodeSchema,
	entryDateSchema,
	entryDaySchema,
} from "@retrospend/api-contract/common";
import { CRYPTO_CURRENCIES, CURRENCIES } from "@retrospend/domain/currencies";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
	defOf,
	type Input,
	inner,
	properties,
	takesString,
	writeInputs,
} from "./write-inputs";

const takes = (schema: unknown, value: unknown) =>
	(schema as z.ZodType).safeParse(value).success;

/** True when `schema` takes a Date somewhere in its wrappers. */
const takesDate = (schema: unknown): boolean =>
	defOf(schema).type === "date" || inner(schema).some(takesDate);
const isCurrency = (key: string, schema: unknown) =>
	/currency$/i.test(key) && takesString(schema);
/** A string that takes a day and not any word, or is called a date. */
const isDay = (key: string, schema: unknown) =>
	takesString(schema) &&
	takes(schema, "2026-12-26") &&
	(key === "date" || !takes(schema, "a-word-abc"));

const BAD_CODES = ["usd", "Usd", "$", "$$$", "US$", "U D", "ÜSD"];
const BAD_DAYS = [
	"0026-12-26",
	"1899-12-31",
	"3000-01-01",
	"9999-12-31",
	"2026-02-30",
];
const BAD_DATES = [
	"+010000-01-01",
	"3000-01-01",
	"1899-12-31",
	"0026-12-26",
].map((day) => new Date(`${day}T00:00:00.000Z`));

/** The currency and day properties, by `<source>:<path>`, with what each takes that it must not. */
function takenBy(inputs: Input[]) {
	const taken = new Map<string, string[]>();
	for (const { source, schema } of inputs)
		for (const prop of properties(schema)) {
			const bad = [
				...(isCurrency(prop.key, prop.schema) ? BAD_CODES : []),
				...(isDay(prop.key, prop.schema) ? BAD_DAYS : []),
				...(takesDate(prop.schema) ? BAD_DATES : []),
			];
			if (bad.length === 0) continue;
			const name = `${source}:${prop.path}`;
			// The members of a union may each have a property of this path.
			taken.set(name, [
				...(taken.get(name) ?? []),
				...bad.filter((value) => takes(prop.schema, value)).map(String),
			]);
		}
	return taken;
}

const STEP =
	"refused unless it is the template's due date, or the one a period before it, so it writes no day further off";

/**
 * Inputs that are not an entry's currency or day, by the end of their path,
 * each with why no list of entries can fail on it.
 */
const NOT_AN_ENTRY: Record<string, string> = {
	":methods[].currency":
		"a note on a payment method, in no amount; read back as the text it is",
	":settings.defaultCurrency":
		"the currency a form starts on; the entry it makes is checked by itself",
	":joinedOn": "a project member's own day, compared with entries only",
	":leftOn": "a project member's own day, compared with entries only",
	":expiresAt": "when a link ends",
	...Object.fromEntries(
		[
			"trpc recurring.confirmAndCreate:dueDate",
			"trpc recurring.skip:dueDate",
			"trpc recurring.unskip:dueDate",
			"trpc recurring.unconfirm:dueDate",
			"trpc wealth.income.confirmRecurring.save:dueDate",
		].map((name) => [name, STEP]),
	),
};

describe("detector", () => {
	const flagged = (schema: z.ZodType) =>
		[...takenBy([{ source: "t", schema }])]
			.filter(([, bad]) => bad.length > 0)
			.map(([name]) => name);

	it("flags a lax currency or day through wrappers, and passes the owners", () => {
		expect(
			flagged(
				z.object({
					currency: z.string().min(3).max(10),
					homeCurrency: z.string().length(3).nullish(),
					rows: z.array(z.object({ date: z.date() })),
					date: z.string().max(10),
					paidOn: z.iso.date().optional(),
				}),
			),
		).toEqual([
			"t:currency",
			"t:homeCurrency",
			"t:rows[].date",
			"t:date",
			"t:paidOn",
		]);
		expect(
			flagged(
				z.object({
					currency: currencyCodeSchema.length(3).default("USD"),
					date: entryDateSchema.optional(),
					paidOn: entryDaySchema.nullish(),
					title: z.string(),
					id: z.string().regex(/^[\w-]+$/),
				}),
			),
		).toEqual([]);
		// One lax member of a union is enough, whichever comes last.
		const lax = z.object({ date: z.string() });
		const good = z.object({ date: entryDaySchema });
		for (const members of [
			[lax, good],
			[good, lax],
		] as const)
			expect(flagged(z.object({ at: z.union(members) }))).toEqual([
				"t:at.date",
			]);
	});
});

describe("write inputs", () => {
	const taken = takenBy(writeInputs());
	const lax = [...taken].filter(([, bad]) => bad.length > 0).map(([n]) => n);
	const isExcused = (name: string) =>
		Object.keys(NOT_AN_ENTRY).some((end) => name.endsWith(end));

	it("take only a currency and a day the app can answer, or are explained", () => {
		expect(lax.filter((name) => !isExcused(name))).toEqual([]);
	});

	it("keep no explanation for an input that is gone or fixed", () => {
		expect(
			Object.keys(NOT_AN_ENTRY).filter(
				(end) => !lax.some((name) => name.endsWith(end)),
			),
		).toEqual([]);
	});

	it("includes every way an expense comes in", () => {
		for (const name of [
			"trpc entry.expense.create.save",
			"trpc entry.expense.update.save",
			"trpc entry.expense.revert.save",
			"trpc entry.shared.create.save",
			"trpc expense.createExpense",
			"trpc sharedTransaction.create",
			"trpc sharedTransaction.update",
			"trpc wealth.income.add.save",
			"v1 POST /expenses",
			"v1 PUT /expenses/{id}",
			"v1 POST /shared-expenses",
		])
			for (const key of ["currency", "date"])
				expect(taken.get(`${name}:${key}`), `${name}:${key}`).toEqual([]);
		expect(taken.get("trpc expense.importExpenses:rows[].date")).toEqual([]);
		expect(taken.get("trpc recurring.create:nextDueDate")).toEqual([]);
		expect(taken.get("v1 POST /recurring:currency")).toEqual([]);
	});
});

describe("the owners", () => {
	it("take every currency and coin the app lists", () => {
		const codes = [
			...Object.keys(CURRENCIES),
			...Object.keys(CRYPTO_CURRENCIES),
		];
		expect(codes.length).toBeGreaterThan(130);
		expect(codes.filter((c) => !takes(currencyCodeSchema, c))).toEqual([]);
	});

	it("take the first and the last day of the years a budget has, as a day and as an instant", () => {
		for (const day of ["1900-01-01", "2026-12-26", "2999-12-31"]) {
			expect(takes(entryDaySchema, day), day).toBe(true);
			expect(takes(entryDateSchema, new Date(day)), day).toBe(true);
		}
	});

	it("refuse in words a person understands", () => {
		const says = (schema: z.ZodType, value: unknown) =>
			schema.safeParse(value).error?.issues.map((i) => i.message);
		expect(says(currencyCodeSchema, "usd")).toEqual(["Pick a currency"]);
		for (const day of [...BAD_DAYS, "soon"])
			expect(says(entryDaySchema, day), day).toEqual(["Pick a valid date"]);
		for (const at of [...BAD_DATES, new Date("x"), "2026-12-26"])
			expect(says(entryDateSchema, at)).toEqual(["Pick a valid date"]);
	});
});
