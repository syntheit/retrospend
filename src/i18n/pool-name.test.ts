import { loadCatalog } from "@retrospend/i18n/load";
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "./locales";

/**
 * The budget's pool has two names, by its style: "To assign" in Every dollar,
 * "Not planned yet" in the others. A text that says one of them for every style
 * is wrong in some, so it takes the name ({pool}). These hold a fixed one.
 */
const FIXED: Readonly<Record<string, string>> = {
	"budgetSheets.pool": "the two names, for the web",
	"mobile.budget.pool": "the two names, for the phone",
	"budgetPage.rail.assign": "both names, by the style",
	"budgetPage.verdict.label.toAssign": "the lead of Every dollar",
	"mobile.budget.verdict.label.toAssign": "the lead of Every dollar",
	"budgetSheets.style.EVERY_DOLLAR.lead": "what Every dollar leads with",
	"mobile.home.tile": "both names, by the style",
	"mobile.budget.help": "both words, one of them shown by the style",
	"budgetSheets.help.toAssign.term": "said of Every dollar only",
	"budgetSheets.figures.budget_notPlannedYet": "for a caller with no budget",
	"budgetSheets.figuresInline.budget_notPlannedYet":
		"for a caller with no budget",
	"mobile.figures.name.budget_notPlannedYet": "for a caller with no budget",
	"mobile.figures.inline.budget_notPlannedYet": "for a caller with no budget",
	"entry.income.planNoBudget": "there is no budget, so no style",
	"mobile.composer.plan.noBudget": "there is no budget, so no style",
	"mobile.budget.planEdit.notPlanned":
		"an envelope with no plan, not the pool's name",
};

/** Every text of a catalog by its key. */
function texts(node: unknown, key: string): [string, string][] {
	if (typeof node === "string") return [[key, node]];
	return Object.entries(node as object).flatMap(([name, child]) =>
		texts(child, key ? `${key}.${name}` : name),
	);
}

const catalogs = await Promise.all(
	SUPPORTED_LOCALES.map(async (locale) => ({
		locale,
		all: texts(await loadCatalog(locale), ""),
	})),
);

describe.each(catalogs)("the pool's name in $locale", ({ all }) => {
	const byKey = new Map(all);
	const names = ["notPlannedYet", "toAssign"].map(
		(name) => byKey.get(`budgetSheets.pool.${name}`) ?? "",
	);

	it("is fixed only where a text means one style, or none", () => {
		const isListed = (key: string) =>
			Object.keys(FIXED).some((one) => `${key}.`.startsWith(`${one}.`));
		const fixed = all
			.filter(
				([key, text]) =>
					names.some((name) => text.includes(name)) && !isListed(key),
			)
			.map(([key, text]) => `${key}: ${text}`);
		expect(fixed).toEqual([]);
	});

	it("is the same wherever it stands", () => {
		const [notPlannedYet, toAssign] = names;
		for (const [place, keys] of [
			["mobile.budget.pool", ["NOT_PLANNED_YET", "TO_ASSIGN"]],
			["budgetPage.rail.assign", ["NOT_PLANNED_YET", "TO_ASSIGN"]],
			["mobile.home.tile", ["notPlanned", "toAssign"]],
			["mobile.budget.help", ["notPlannedTitle", "toAssignTitle"]],
		] as const)
			expect(
				keys.map((key) => byKey.get(`${place}.${key}`)),
				place,
			).toEqual([notPlannedYet, toAssign]);
		for (const app of ["mobile.budget", "budgetPage"])
			expect(byKey.get(`${app}.verdict.label.toAssign`), app).toBe(toAssign);
	});
});
