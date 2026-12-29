import { describe, expect, it } from "vitest";
import { listContractRoutes } from "../common/meta";
import { contract } from "../index";
import { V1_ALLOWED } from "./v1-allowed";
import { GROUPS, placeOf, placesOf, ROUTES, SERVER_PART } from "./v1-places";

const routes = listContractRoutes(contract);
const named = (key: string) => {
	const route = routes.find((r) => r.key.join(".") === key);
	if (!route) throw new Error(`No route ${key}`);
	return route;
};

describe("where a protected account's routes are answered", () => {
	it("gives every contract route exactly one place", () => {
		const wrong = routes
			.map((r) => [r.key.join("."), placesOf(r).length] as const)
			.filter(([, places]) => places !== 1);
		expect(wrong).toEqual([]);
	});

	it("names no route or group the contract does not have, and no group that places nothing", () => {
		const keys = new Set(routes.map((r) => r.key.join(".")));
		expect(Object.keys(ROUTES).filter((k) => !keys.has(k))).toEqual([]);
		const byGroup = new Set(
			routes
				.filter(
					(r) =>
						r.meta.scope !== "public" &&
						!Object.hasOwn(V1_ALLOWED, `${r.method} ${r.path}`) &&
						!Object.hasOwn(ROUTES, r.key.join(".")),
				)
				.map((r) => r.key[0]),
		);
		expect(Object.keys(GROUPS).sort()).toEqual([...byGroup].sort());
	});

	it("sends exactly what the server answers for a protected account", () => {
		for (const route of routes) {
			const name = route.key.join(".");
			const answered =
				route.meta.scope === "public" ||
				Object.hasOwn(V1_ALLOWED, `${route.method} ${route.path}`);
			if (placeOf(route) === "server" || SERVER_PART[name])
				expect([name, answered]).toEqual([name, true]);
			else expect([name, answered]).toEqual([name, false]);
		}
	});

	it("gives a server part only to routes the phone answers", () => {
		for (const key of Object.keys(SERVER_PART))
			expect([key, placeOf(named(key))]).toEqual([key, "phone"]);
	});

	it("locks a route in no list and one in two", () => {
		const route = named("accounts.list");
		expect(placeOf(route)).toBe("phone");
		expect(placeOf({ ...route, key: ["brand-new", "list"] })).toBe("locked");
		expect(
			placeOf({ ...named("platform.me"), key: ["budget", "export"] }),
		).toBe("locked");
	});

	it("keeps the counts reviewed: a change of any is a change of what leaves the phone", () => {
		const count = { server: 0, phone: 0, locked: 0 };
		for (const r of routes) count[placeOf(r)]++;
		expect(count).toMatchInlineSnapshot(`
			{
			  "locked": 95,
			  "phone": 228,
			  "server": 147,
			}
		`);
	});

	it("locks file import and AI, and keeps every ledger write on the phone", () => {
		for (const key of [
			"imports.upload",
			"imports.finalize",
			"settings.aiStatus",
			"sync.expenses",
			"webhooks.create",
			"exports.request",
		])
			expect([key, placeOf(named(key))]).toEqual([key, "locked"]);
		for (const key of [
			"expenses.create",
			"income.create",
			"transfers.create",
			"accounts.updateBalance",
			"recurring.confirm",
			"budget.assign",
			"budget.createRule",
			"budget.updateRule",
			"budget.reorderRules",
			"budget.archiveRule",
			"budget.applyRule",
			"budget.previewApplyRule",
			"categories.create",
			"settings.update",
			"search.search",
		])
			expect([key, placeOf(named(key))]).toEqual([key, "phone"]);
	});
});
