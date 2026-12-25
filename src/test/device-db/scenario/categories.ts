/** Categories, and the settings a person keeps to themselves. */
import type { World } from "./world";

export async function categories(w: World): Promise<void> {
	const { call, both, undo, id, home, categoryIds } = w;
	const [, second, , fourth] = categoryIds;
	await undo(
		"categories",
		await both("categories.create", {
			id: id(30),
			name: "Pets",
			color: "teal",
		}),
	);
	const garden = { id: id(31), name: "Garden", color: "red", kind: "expense" };
	await both("categories.create", garden);
	await both("categories.create", { ...garden, id: id(32) });
	await undo(
		"categories",
		await both("categories.update", {
			id: second,
			name: "Renamed",
			color: "pink",
			excludeByDefault: true,
		}),
	);
	// A version it no longer has.
	await both("categories.update", {
		id: second,
		color: "blue",
		expectedVersion: 0,
	});
	await call("expenses.create", {
		id: id(33),
		title: "Seeds",
		amount: "3.5",
		currency: home,
		date: "2026-10-13",
		categoryId: garden.id,
	});
	await undo(
		"categories",
		await both("categories.merge", { id: garden.id, targetId: fourth }),
	);
	await undo(
		"categories",
		await both("categories.delete", { id: garden.id, uncategorize: true }),
	);
	await call("categories.list", {});
	await call("search.search", { q: "seeds" });
}

export async function settings(w: World): Promise<void> {
	const { call, home, categoryIds } = w;
	await call("settings.update", {
		monthlyIncome: { minor: 250_000, currency: home },
		numberFormat: "dot_comma",
	});
	await call("settings.get");
	await call("entry.setDefaultRateType", {
		homeCurrency: "ARS",
		rateType: "mep",
	});
	await call("entry.defaultRateTypes");
	await call("entry.setDefaultRateType", {
		homeCurrency: "ARS",
		rateType: null,
	});
	for (const page of ["analytics", "wealth"])
		await call("settings.getPage", { page });
	await call("settings.updatePage", {
		page: "wealth",
		settings: { showHistoryChart: false },
	});
	await call("settings.setCategoryPreference", {
		categoryId: categoryIds[0],
		isFlexible: true,
	});
	await call("settings.listCategoryPreferences", {});
	await call("settings.deleteCategoryPreference", {
		categoryId: categoryIds[0],
	});
	for (const exchangeRateId of w.rateIds)
		await call("settings.addFavoriteRate", { exchangeRateId });
	const { items } = await call("settings.listFavoriteRates", {});
	await call("settings.reorderFavoriteRates", {
		exchangeRateIds: items
			.map((r: { exchangeRateId: string }) => r.exchangeRateId)
			.reverse(),
	});
	await call("settings.removeFavoriteRate", { exchangeRateId: w.rateIds[0] });

	const { items: needs } = await call("needs-you.list");
	const itemId = needs[0].id;
	await call("needs-you.snooze", { id: w.id(34), itemId });
	await call("needs-you.list");
	await call("needs-you.unsnooze", { itemId });
}
