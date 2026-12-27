import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { CloseSheet } from "./close-sheet";

// The stored summary says what every envelope was below zero. One without a
// limit in that month went over nothing, and its row of that month says so.
const s = vi.hoisted(() => ({ asked: [] as unknown[] }));

vi.mock("~/components/ui/sheet", () => ({
	Sheet: (p: { children: unknown }) => p.children,
}));
vi.mock("./pool", () => ({ usePoolName: () => "Pool" }));
vi.mock("./use-write", () => ({
	useBudgetWrite: () => ({ refresh: async () => {} }),
}));
vi.mock("./use-month", () => {
	const row = (id: string, name: string, status: string) =>
		[id, { id, name, status, icon: null, color: null }] as const;
	return {
		useMonth: (month: number) => {
			s.asked.push(month);
			// In December nothing is over.
			const over = month === 202611 ? "OVERSPENT" : "NO_TARGET";
			return {
				data: { book: { currency: "ARS" } },
				loading: false,
				byId: new Map([
					row("limited", "Groceries", over),
					row("tracked", "Dining", "NO_TARGET"),
				]),
			};
		},
	};
});
vi.mock("~/trpc/react", () => {
	const envelope = (id: string, overspent: number) => ({
		id,
		overspent,
		returned: 0,
		swept: 0,
	});
	return {
		api: {
			envelope: {
				acknowledgeMonth: { useMutation: () => ({}) },
				monthSummary: {
					useQuery: () => ({
						isLoading: false,
						data: {
							revision: 1,
							acknowledgedRevision: 0,
							lateEntries: 0,
							recalc: null,
							summary: {
								currency: "ARS",
								moneyIn: 0,
								assigned: 0,
								held: [],
								envelopes: [
									envelope("limited", 15_000),
									envelope("tracked", 8_000),
									envelope("archived", 2_500),
								],
							},
						},
					}),
				},
			},
		},
	};
});

describe("the summary of a closed month", () => {
	it("lists what went over by that month's own page, and an envelope gone since", () => {
		const text = render(
			h(CloseSheet, {
				open: true,
				onClose: () => {},
				month: 202612,
				closedMonth: 202611,
			}),
		).replace(/<[^>]+>/g, " ");
		expect(text).toContain("Groceries");
		expect(text).toContain("150");
		expect(text).toContain("25");
		expect(text).not.toMatch(/Dining|80\b/);
		expect(s.asked).toEqual([202612, 202611]);
	});
});
