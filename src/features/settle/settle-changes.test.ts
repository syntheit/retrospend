// Server-rendered markup of what a payment changes: every figure under its own
// name. A payment to you returns held money to the budget's pool.
import { createElement as h } from "react";
import { expect, it, vi } from "vitest";
import { MoneyPrefsValue } from "~/components/money/use-money-locale";
import { render } from "~/components/ui/__tests__/render";
import { budgetPreviewWith } from "~/test/budget-preview";
import { Changes } from "./settle-changes";

vi.mock("~/trpc/react", () => ({
	api: {
		envelope: {
			getMonth: {
				useQuery: (_: object, { enabled }: { enabled: boolean }) => ({
					data: enabled ? { toAssign: { poolName: "TO_ASSIGN" } } : undefined,
				}),
			},
		},
	},
}));

type Preview = Parameters<typeof Changes>[0]["preview"];
const ars = (minor: number) => ({ minor, currency: "ARS" });
const moved = (id: string, before: number, after: number) => ({
	id,
	currency: "ARS",
	before: ars(before),
	after: ars(after),
	delta: ars(after - before),
	figureAfter: [ars(after)],
});
const text = (
	preview: Partial<Pick<Preview, "changes" | "unchanged" | "unavailable">>,
) =>
	render(
		h(
			MoneyPrefsValue,
			{ value: { homeCurrency: "ARS" } },
			h(Changes, {
				preview: { changes: [], unchanged: [], unavailable: [], ...preview },
				person: { name: "Ana" } as Parameters<typeof Changes>[0]["person"],
			}),
		),
	).replace(/<[^>]*>/g, " ");

it("names what the payment moves in the budget, and never as what you owe", () => {
	const said = text({
		changes: [
			moved("owed.owedToYou", 5_000, 0),
			moved("budget.notPlannedYet", 1_000, 6_000),
			moved("budget.heldForOthers", 5_000, 0),
		],
	});
	expect(said).toContain("Owed to you, all people");
	expect(said).toContain("To assign");
	expect(said).toContain("Held for others");
	expect(said).not.toContain("You owe");
});

it("names what stays, and what could not be read, by its own name", () => {
	const said = text({
		unchanged: [{ id: "netWorth", value: [ars(1)] }],
		unavailable: [
			{ id: "budget.heldForOthers", before: [ars(1)], after: null },
		],
	});
	expect(said).toContain("net worth");
	expect(said).toContain("held for others");
	expect(said).not.toContain("your balance with Ana");
});

it("says nothing of a budget there is none of", async () => {
	expect(text(await budgetPreviewWith("none")).trim()).toBe("");
});

it("says that a budget with a rate missing could not be checked", async () => {
	const said = text(await budgetPreviewWith("a missing rate"));
	expect(said).toContain("Could not check To assign, held for others");
});
