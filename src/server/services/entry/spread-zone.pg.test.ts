/**
 * A spread expense on real Postgres, in an ARS home (blue, 1 USD = 1545), for
 * people whose zone is not UTC: every way to write one (the web's sheet, API
 * v1, the old form, a CSV import) puts one part in each month of the person's
 * own calendar, and the undo of an edit puts back the parts that were stored,
 * whatever days they are on.
 *
 * By hand: USD 100.00 is ARS 154,500.00. Over 3 parts that is USD 33.34 +
 * 33.33 + 33.33 and ARS 51,500.00 each. USD 90.00 is ARS 139,050.00, over 4
 * parts USD 22.50 and ARS 34,762.50 each. New York is at -4 until Nov 1, 02:00,
 * then at -5; Berlin at +1 until Mar 29, then at +2; Tokyo always at +9.
 */
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { appRouter } from "~/server/api/root";
import { createCallerFactory } from "~/server/api/trpc";
import {
	asMobile,
	call,
	expectBody,
} from "~/server/api/v1/core/__tests__/harness";
import { seedArsRatesOn } from "~/server/services/accounts/test-fixtures";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { makeSession } from "~/test/trpc-test-utils";
import { type RestoreToken, readPayload, signPayload } from "./restore-token";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const NEW_YORK = "America/New_York";
const BERLIN = "Europe/Berlin";
const TOKYO = "Asia/Tokyo";

let removeRates: () => Promise<unknown>;
beforeAll(async () => {
	removeRates = await seedArsRatesOn(
		["2026-02-28", "2026-03-01", "2026-10-01"].map(
			(day) => [new Date(`${day}T00:00:00.000Z`), "blue", "1545"] as const,
		),
	);
});
afterAll(() => removeRates());

/** An ARS person in `zone`: the web tells it on each request, a phone's v1 calls here leave it to the saved one. */
async function person(zone: string) {
	const { user, db } = await createTestUser();
	await adminDb.user.update({
		where: { id: user.id },
		data: { homeCurrency: "ARS", timeZone: zone, defaultRateTypes: {} },
	});
	const { id: categoryId } = await fixtureDb.category.create({
		data: { userId: user.id, name: "Home", color: "teal" },
	});
	const web = createCallerFactory(appRouter)({
		session: makeSession({ id: user.id }),
		db,
		headers: new Headers({ "x-timezone": zone }),
	});
	const sofa = (over: Record<string, unknown> = {}) => ({
		title: "Sofa",
		amount: "100.00",
		currency: "USD",
		rateType: "blue",
		date: "2026-10-01",
		categoryId,
		amortizeOver: 3,
		...over,
	});
	return { userId: user.id, web, sofa };
}

const storedParts = (parentId: string) =>
	fixtureDb.expense.findMany({
		where: { parentId },
		orderBy: [{ date: "asc" }, { id: "asc" }],
	});

const partsOf = async (parentId: string) =>
	(await storedParts(parentId)).map((p) => [
		p.date.toISOString(),
		p.amount.toFixed(2),
		p.homeAmount?.toFixed(2),
	]);

const NEW_YORK_3 = [
	["2026-10-01T04:00:00.000Z", "33.34", "51500.00"],
	["2026-11-01T04:00:00.000Z", "33.33", "51500.00"],
	["2026-12-01T05:00:00.000Z", "33.33", "51500.00"],
];
const NEW_YORK_4 = [
	["2026-10-01T04:00:00.000Z", "22.50", "34762.50"],
	["2026-11-01T04:00:00.000Z", "22.50", "34762.50"],
	["2026-12-01T05:00:00.000Z", "22.50", "34762.50"],
	["2027-01-01T05:00:00.000Z", "22.50", "34762.50"],
];
const TOKYO_3 = [
	["2026-02-28T15:00:00.000Z", "33.34", "51500.00"],
	["2026-03-31T15:00:00.000Z", "33.33", "51500.00"],
	["2026-04-30T15:00:00.000Z", "33.33", "51500.00"],
];
const BERLIN_DAYS = [
	"2026-02-28T23:00:00.000Z",
	"2026-03-31T22:00:00.000Z",
	"2026-04-30T22:00:00.000Z",
];

const c = contract.expenses;
type Write = { expense: { id: string }; undo: string };

async function v1Of(userId: string) {
	const headers = await asMobile(userId);
	const send = (method: string, path: string, body: unknown) =>
		call(path, { method, headers, body, idempotent: true });
	return {
		create: async (body: unknown) =>
			expectBody<Write>(await send("POST", "/expenses", body), c.create, 201),
		replace: async (id: string, body: unknown) =>
			expectBody<Write>(await send("PUT", `/expenses/${id}`, body), c.update),
		undo: async (token: string) =>
			expectBody<{ redo: string }>(
				await send("POST", "/expenses/undo", { token }),
				c.undo,
			),
	};
}

describe("a spread expense lands once in each of the person's months", () => {
	it("the web's sheet, created and edited in New York", async () => {
		const { web, sofa } = await person(NEW_YORK);
		const id = randomUUID();
		await web.entry.expense.create.save({ id, ...sofa() });
		expect(await partsOf(id)).toEqual(NEW_YORK_3);
		await web.entry.expense.update.save({
			id,
			...sofa({ amount: "90.00", amortizeOver: 4 }),
		});
		expect(await partsOf(id)).toEqual(NEW_YORK_4);
	});

	it("API v1, created and replaced, in the saved zone when the call names none", async () => {
		const { userId, sofa } = await person(TOKYO);
		const v1 = await v1Of(userId);
		const made = await v1.create(sofa({ date: "2026-03-01" }));
		expect(await partsOf(made.expense.id)).toEqual(TOKYO_3);
		await v1.replace(
			made.expense.id,
			sofa({ date: "2026-10-01", amount: "90.00", amortizeOver: 4 }),
		);
		expect(await partsOf(made.expense.id)).toEqual([
			["2026-09-30T15:00:00.000Z", "22.50", "34762.50"],
			["2026-10-31T15:00:00.000Z", "22.50", "34762.50"],
			["2026-11-30T15:00:00.000Z", "22.50", "34762.50"],
			["2026-12-31T15:00:00.000Z", "22.50", "34762.50"],
		]);
	});

	it("the old form, created and edited in Berlin", async () => {
		const { web, sofa } = await person(BERLIN);
		const id = randomUUID();
		const form = {
			...sofa(),
			id,
			amount: 100,
			date: new Date("2026-02-28T23:00:00.000Z"),
		};
		await web.expense.createExpense(form);
		const days = async () =>
			(await storedParts(id)).map((p) => p.date.toISOString());
		expect(await days()).toEqual(BERLIN_DAYS);
		await web.expense.updateExpense({ ...form, amount: 90 });
		expect(await days()).toEqual(BERLIN_DAYS);
	});

	it("a CSV import in Tokyo", async () => {
		const { userId, web } = await person(TOKYO);
		await web.expense.importExpenses({
			rows: [
				{
					title: "Imported sofa",
					amount: 100,
					currency: "USD",
					date: new Date("2026-02-28T15:00:00.000Z"),
					isAmortized: true,
					amortizeDuration: 3,
				},
			],
		});
		const { id } = await fixtureDb.expense.findFirstOrThrow({
			where: { userId, isAmortizedParent: true },
		});
		expect((await partsOf(id)).map(([day]) => day)).toEqual(
			TOKYO_3.map(([day]) => day),
		);
	});
});

describe("the undo of an edit puts back the parts that were stored", () => {
	/** The third part as a server that stepped in UTC stored it: Nov 30 in New York. */
	async function oldSpread() {
		const who = await person(NEW_YORK);
		const id = randomUUID();
		await who.web.entry.expense.create.save({ id, ...who.sofa() });
		await fixtureDb.expense.updateMany({
			where: { parentId: id, date: new Date("2026-12-01T05:00:00.000Z") },
			data: { date: new Date("2026-12-01T04:00:00.000Z") },
		});
		return { ...who, id, before: await storedParts(id) };
	}

	it("on the web, every column and id of them", async () => {
		const { web, sofa, id, before } = await oldSpread();
		const edited = await web.entry.expense.update.save({
			id,
			...sofa({ amount: "90.00", amortizeOver: 4 }),
		});
		expect(await partsOf(id)).toEqual(NEW_YORK_4);
		await web.entry.expense.revert.save({
			...edited.value.restore,
			expectedUpdatedAt: edited.value.updatedAt,
		} as never);
		expect(await storedParts(id)).toEqual(before);
	});

	it("on the web, after an edit that stopped the spread", async () => {
		const { web, sofa, id, before } = await oldSpread();
		const edited = await web.entry.expense.update.save({
			id,
			...sofa({ amortizeOver: undefined }),
		});
		expect(await storedParts(id)).toEqual([]);
		await web.entry.expense.revert.save({
			...edited.value.restore,
			expectedUpdatedAt: edited.value.updatedAt,
		} as never);
		expect(await storedParts(id)).toEqual(before);
	});

	it("spreads again, in the person's zone, for a token without parts or another spread than it signed", async () => {
		const { web, sofa, id } = await oldSpread();
		const edited = await web.entry.expense.update.save({
			id,
			...sofa({ amount: "90.00", amortizeOver: 4 }),
		});
		const { restore } = edited.value.restore;
		// A token signed by the release before this one.
		const signed = readPayload(restore as RestoreToken) as {
			payload: { figures: object; parts?: unknown };
		};
		// A server from before the parts writes every figure it finds to the row.
		expect(signed.payload.figures).not.toHaveProperty("parts");
		expect(signed.payload).toHaveProperty("parts");
		delete signed.payload.parts;
		const undone = await web.entry.expense.revert.save({
			...edited.value.restore,
			restore: signPayload(signed),
			expectedUpdatedAt: edited.value.updatedAt,
		} as never);
		expect(await partsOf(id)).toEqual(NEW_YORK_3);
		await web.entry.expense.revert.save({
			...edited.value.restore,
			amortizeOver: 2,
			expectedUpdatedAt: undone.value.updatedAt,
		} as never);
		expect((await partsOf(id)).map(([day]) => day)).toEqual([
			"2026-10-01T04:00:00.000Z",
			"2026-11-01T04:00:00.000Z",
		]);
	});

	it("through v1's undo and redo tokens", async () => {
		const { userId, sofa, id, before } = await oldSpread();
		const v1 = await v1Of(userId);
		const edited = await v1.replace(id, sofa({ title: "Couch" }));
		// The edit spreads again, on the right days now.
		expect(await partsOf(id)).toEqual(NEW_YORK_3);
		const undone = await v1.undo(edited.undo);
		expect(await storedParts(id)).toEqual(before);
		await v1.undo(undone.redo);
		expect(await partsOf(id)).toEqual(NEW_YORK_3);
	});
});

describe("the web's duplicate check and day list read the person's day", () => {
	it("in Tokyo, noon on Aug 1 finds Aug 1 and not Aug 2", async () => {
		const { userId, web } = await person(TOKYO);
		await fixtureDb.expense.createMany({
			// Aug 1 and Aug 2 at midnight in Tokyo.
			data: [
				["Ramen", "2026-07-31T15:00:00.000Z"],
				["Sushi", "2026-08-01T15:00:00.000Z"],
			].map(([title, date]) => ({
				userId,
				title: title as string,
				amount: "12",
				currency: "USD",
				exchangeRate: "1",
				amountInUSD: "12",
				pricingSource: "MANUAL",
				status: "FINALIZED" as const,
				date: new Date(date as string),
			})),
		});
		const date = new Date("2026-08-01T03:00:00.000Z");
		const isDuplicate = async (title: string) =>
			(
				await web.expense.checkDuplicate({
					title,
					amount: 12,
					currency: "USD",
					date,
				})
			).isDuplicate;
		expect(await isDuplicate("Ramen")).toBe(true);
		expect(await isDuplicate("Sushi")).toBe(false);
		const listed = await web.expense.getExpensesByDate({ date });
		expect(listed.map((e) => e.title)).toEqual(["Ramen"]);
	});
});
