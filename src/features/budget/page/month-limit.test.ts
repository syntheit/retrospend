import { createElement as h, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import type { EnvelopeGroupDto, EnvelopeRowDto } from "~/lib/schemas/envelope";
import { GroupsList } from "./groups-list";
import { GroupsTable } from "./groups-table";
import type { BudgetActions } from "./use-budget-actions";

// A Limits envelope whose limit is for this month only has no target: the
// server says it has a limit, so its row reads like any limit, and says whose
// month it is.

vi.mock("~/components/actions/action-menu", () => ({
	ActionArea: (p: { children: ReactNode }) => p.children,
	ActionMenu: (p: { target: { noLimit?: boolean } }) =>
		p.target.noLimit ? "menu:set-limit" : "menu",
}));

const ars = (minor: number) => ({ minor, currency: "ARS" });
const words = (html: string) =>
	html
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();

function envelope(
	assigned: number,
	spent: number,
	extra: Partial<EnvelopeRowDto> = {},
): EnvelopeRowDto {
	return {
		id: "e-groceries",
		name: "Groceries",
		icon: null,
		color: null,
		kind: "MONTHLY",
		groupId: "g1",
		isDefault: false,
		sortOrder: 0,
		categoryIds: [],
		carryIn: ars(0),
		assigned: ars(assigned),
		activity: ars(-spent),
		spent: ars(spent),
		spentBasis: null,
		left: ars(assigned - spent),
		pending: ars(0),
		status: "NO_TARGET",
		hasLimit: true,
		target: null,
		leftThisWeek: null,
		...extra,
	};
}

function props(e: EnvelopeRowDto) {
	const totals = {
		carryIn: ars(0),
		assigned: e.assigned,
		activity: e.activity,
		spent: e.spent,
		spentBasis: null,
		left: e.left,
		over: ars(0),
		limitLeft: null,
		need: ars(0),
		count: 1,
	};
	const group: EnvelopeGroupDto = {
		id: "g1",
		name: "Food",
		role: null,
		sortOrder: 0,
		totals,
		envelopes: [e],
	};
	return {
		groups: [group],
		columns: "limits" as const,
		isOpen: () => true,
		onToggle: () => {},
		actions: { envelope: { setLimit: () => {} } } as unknown as BudgetActions,
		readOnly: false,
		filtering: false,
	};
}

/** The words of the envelope's own row, without the group's line above it. */
const row = (html: string) => {
	const at = html.indexOf('data-envelope="e-groceries"');
	return words(html.slice(html.lastIndexOf("<", at)));
};

for (const [name, List] of [
	["table", GroupsTable],
	["list", GroupsList],
] as const) {
	describe(`a month-only limit in the ${name}`, () => {
		it("shows the limit's Left and says it is for this month", () => {
			const text = row(render(h(List, props(envelope(8_000_000, 3_000_000)))));
			expect(text).toContain("Only this month");
			expect(text).toContain("50,000");
			expect(text).not.toMatch(/No limit|Set a limit/);
		});

		it("still offers Set a limit in the menu, as no limit stands", () => {
			const text = row(render(h(List, props(envelope(8_000_000, 3_000_000)))));
			expect(text).toContain("menu:set-limit");
		});

		it("offers none with a standing limit", () => {
			const e = envelope(8_000_000, 3_000_000, {
				status: "FUNDED",
				target: {
					kind: "MONTHLY",
					amount: ars(5_000_000),
					need: ars(0),
					incomplete: false,
				} as EnvelopeRowDto["target"],
			});
			expect(row(render(h(List, props(e))))).not.toContain("menu:set-limit");
		});

		it("says Overspent when the server does", () => {
			const e = envelope(8_000_000, 9_000_000, {
				status: "OVERSPENT",
			});
			const text = row(render(h(List, props(e))));
			expect(text).toContain("Only this month");
			expect(text).toContain("10,000");
			expect(text).toMatch(/over/i);
			expect(text).not.toMatch(/No limit|Set a limit/);
		});

		it.each([
			["the server says so, whatever money it holds", false],
			["an older server says nothing", undefined],
		])("keeps No limit when %s", (_, hasLimit) => {
			const e = envelope(1_000_000, 3_000_000, { hasLimit });
			const text = row(render(h(List, props(e))));
			expect(text).toContain("No limit");
			expect(text).not.toContain("Only this month");
			expect(text).toContain("menu:set-limit");
		});
	});
}
