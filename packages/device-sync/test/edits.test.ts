/** The field rules of an edit made on older rows, and the list of edit routes held to the contract. */
import { contract } from "@retrospend/api-contract";
import { describe, expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { wholeRow } from "../../device-server/test/whole-row";
import { EDITS, fieldsNow, rebase } from "../src/edits";
import { newDeviceDb } from "./fake-db";

interface Procedure {
	"~orpc": {
		route: { method?: string };
		inputSchema?: { shape?: Record<string, unknown> };
	};
}
/** Every route of the contract by its dotted path. */
function routes(node: object, path: string[] = []): Map<string, Procedure> {
	const out = new Map<string, Procedure>();
	for (const [name, child] of Object.entries(node)) {
		const at = [...path, name];
		if ("~orpc" in child) out.set(at.join("."), child as Procedure);
		else for (const [k, v] of routes(child, at)) out.set(k, v);
	}
	return out;
}
const all = routes(contract);

/** Update routes that need no rule here, and why. */
const EXCUSED: Record<string, string> = {
	"accounts.updateBalance":
		"One figure, checked against the balance the person saw: a moved balance is for them to look at",
	"admin.updateAiSettings": "Not personal: runs on the server",
	"admin.updateSettings": "Not personal: runs on the server",
	"budget.updateRule": "Income rules are locked on a protected account",
	"notifications.updatePreferences": "Kept on the server",
	"profile.update": "Kept on the server",
	"projects.update": "Shared: runs on the server",
	"settings.update": "Names only the fields it changes, each on its own",
	"settings.updatePage": "One value, a page's settings",
	"shared-expenses.update": "Shared: runs on the server",
	"webhooks.update": "Kept on the server",
};

describe("the edit routes", () => {
	it("every update route of the contract has a rule or a reason", () => {
		const updates = [...all.keys()].filter((r) => /\.update[A-Z]?\w*$/.test(r));
		expect(updates.length).toBeGreaterThan(10);
		const open = updates.filter((r) => !EDITS[r] && !EXCUSED[r]);
		expect(open).toEqual([]);
		expect(Object.keys(EXCUSED).filter((r) => !all.has(r))).toEqual([]);
	});

	it.each(Object.entries(EDITS))(
		"%s names every field of its input, and whether it replaces the row",
		(name, edit) => {
			const def = all.get(name)?.["~orpc"];
			const fields = Object.keys(def?.inputSchema?.shape ?? {});
			expect(fields).toContain(edit.id);
			// A client's own ids for rows the write makes, and a field the route refuses.
			const own = ["id", "legId", "rateTypeId", "kind"];
			expect(
				fields.filter(
					(f) => f !== edit.id && !own.includes(f) && !edit.fields[f],
				),
			).toEqual([]);
			expect(
				Object.keys(edit.fields).filter((f) => !fields.includes(f)),
			).toEqual([]);
			expect(edit.replaces).toBe(def?.route.method === "PUT");
			for (const f of edit.together?.flat() ?? [])
				expect(edit.fields[f], f).toBeDefined();
		},
	);
});

const EARLY = "2026-12-24T10:00:00.000Z";
const LATE = "2026-12-24T11:00:00.000Z";
const at = (fields: object, updatedAt = EARLY) => ({
	fields: fields as Record<string, unknown>,
	updatedAt,
});
type EditName = "expenses.update" | "accounts.update" | "recurring.update";
const merge = (
	route: EditName,
	input: object,
	base: object,
	now: ReturnType<typeof at>,
) => rebase(EDITS[route] as never, input, base as never, now, LATE);

const taxi = {
	title: "Taxi",
	amount: "12.5",
	currency: "USD",
	date: "2026-12-23",
	rateType: "blue",
	customRate: null,
	categoryId: "food",
	location: "Bar",
};

describe("an edit on newer rows", () => {
	it("a number written another way is not a change", () => {
		const { input, clashes } = merge(
			"expenses.update",
			{ ...taxi, amount: "12.50", title: "Cab" },
			taxi,
			at({ ...taxi, amount: "99" }),
		);
		expect(input).toMatchObject({ title: "Cab", amount: "99" });
		expect(clashes).toEqual([]);
	});

	it("the money fields move together: a changed amount keeps its currency, day and rate", () => {
		const theirs = {
			...taxi,
			currency: "ARS",
			date: "2026-12-01",
			rateType: null,
		};
		const mine = { ...taxi, amount: "20" };
		const { input, clashes } = merge("expenses.update", mine, taxi, at(theirs));
		expect(input).toEqual(mine);
		expect(clashes).toEqual([
			{
				kept: "mine",
				mine: {
					amount: "20",
					currency: "USD",
					date: "2026-12-23",
					rateType: "blue",
				},
				theirs: {
					amount: "12.5",
					currency: "ARS",
					date: "2026-12-01",
					rateType: null,
				},
			},
		]);
		// And the other way round: theirs are all kept when only the title was mine.
		const title = merge(
			"expenses.update",
			{ ...taxi, title: "Cab" },
			taxi,
			at(theirs),
		);
		const { rateType: _gone, customRate: _never, ...kept } = theirs;
		expect(title.input).toEqual({ ...kept, title: "Cab" });
		expect(title.clashes).toEqual([]);
	});

	it("a typed rate follows with the rest of the money", () => {
		const theirs = { ...taxi, rateType: "custom", customRate: "1500" };
		const { input } = merge(
			"expenses.update",
			{ ...taxi, title: "Cab" },
			taxi,
			at(theirs),
		);
		expect(input).toMatchObject({
			title: "Cab",
			rateType: "custom",
			customRate: "1500",
		});
	});

	it("a rate type left out is not a choice, a cleared field is", () => {
		const { rateType: _r, customRate: _c, location: _l, ...sent } = taxi;
		const { input, clashes } = merge(
			"expenses.update",
			sent,
			taxi,
			at({ ...taxi, amount: "99", rateType: "mep" }),
		);
		expect(input).toMatchObject({ amount: "99", rateType: "mep" });
		expect(input).not.toHaveProperty("location");
		expect(clashes).toEqual([]);
	});

	it("both phones choosing the same value is no clash, and the later of two values stays", () => {
		const now = { ...taxi, title: "Cab" };
		expect(merge("expenses.update", now, taxi, at(now)).clashes).toEqual([]);
		const later = merge(
			"expenses.update",
			{ ...taxi, title: "Bus" },
			taxi,
			at(now, "2026-12-24T12:00:00.000Z"),
		);
		expect(later.input).toMatchObject({ title: "Cab" });
		expect(later.clashes).toMatchObject([{ kept: "theirs" }]);
	});

	it("a partial edit says its money in full only when it wins, and never names what it left out", () => {
		const rent = {
			name: "Rent",
			amount: "10",
			currency: "USD",
			amountMode: "fixed",
		};
		const theirs = at({ ...rent, currency: "ARS", name: "Home" });
		expect(
			merge("recurring.update", { amount: "20" }, rent, theirs).input,
		).toEqual({
			amount: "20",
			currency: "USD",
			amountMode: "fixed",
		});
		expect(
			merge(
				"recurring.update",
				{ paused: true },
				{ ...rent, paused: false },
				at({ ...rent, currency: "ARS", paused: false }),
			).input,
		).toEqual({
			paused: true,
		});
	});

	it("a balance the person did not touch follows the account; one they typed keeps its check", () => {
		const cash = {
			name: "Cash",
			balance: "100",
			expectedBalance: "100",
			expectedVersion: 1,
		};
		const now = at({
			...cash,
			balance: "70",
			expectedBalance: "70",
			expectedVersion: 2,
		});
		expect(
			merge("accounts.update", { ...cash, name: "Wallet" }, cash, now).input,
		).toEqual({
			name: "Wallet",
			balance: "70",
			expectedBalance: "70",
			expectedVersion: 2,
		});
		// Refused by the route: the balance is not the one they saw.
		expect(
			merge("accounts.update", { ...cash, balance: "500" }, cash, now).input,
		).toMatchObject({
			balance: "500",
			expectedBalance: "100",
		});
	});
});

it("reads the row in the input's form: the day in the action's zone, a typed rate, the months of a spread", async () => {
	const db = newDeviceDb();
	const client = db.client as unknown as PrismaClient;
	db.load([
		wholeRow("User", {
			id: "u",
			name: "A",
			username: "a",
			email: "a@x.invalid",
		}),
	]);
	const row = (id: string, over: object) => ({
		id,
		userId: "u",
		title: "Sofa",
		amount: "300.10",
		currency: "USD",
		// Still the 23rd in Buenos Aires.
		date: new Date("2026-12-24T02:00:00.000Z"),
		amountInUSD: "0",
		exchangeRate: "1",
		pricingSource: "test",
		...over,
	});
	await client.expense.create({
		data: row("e", {
			isAmortizedParent: true,
			rateType: "custom",
			homeRate: "1500.5",
			homeAmount: "450300.05",
			homeCurrency: "ARS",
		}),
	});
	for (const n of [1, 2, 3])
		await client.expense.create({
			data: row(`e${n}`, { parentId: "e", isAmortizedChild: true }),
		});
	const edit = EDITS["expenses.update"] as never;
	const now = await fieldsNow(
		edit,
		db,
		{ id: "e" },
		"America/Argentina/Buenos_Aires",
	);
	expect(now?.fields).toMatchObject({
		amount: "300.1",
		date: "2026-12-23",
		customRate: "1500.5",
		amortizeOver: 3,
	});
	expect(now?.fields.expectedUpdatedAt).toBe(now?.updatedAt);
	expect(await fieldsNow(edit, db, { id: "gone" }, "UTC")).toBeNull();
});
