import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { ClosedHero } from "./closed-hero";

// The stored summary counts 8,000 below zero, all of it in envelopes without
// a limit; the month's verdict says what went over.
const ars = (minor: number) => ({ minor, currency: "ARS" });
vi.mock("~/trpc/react", () => ({
	api: {
		envelope: {
			monthSummary: {
				useQuery: () => ({
					data: {
						summary: {
							currency: "ARS",
							moneyIn: 100_000,
							assigned: 50_000,
							overspent: 800_000,
						},
					},
				}),
			},
		},
	},
}));

const words = (over: number) =>
	render(
		h(ClosedHero, {
			month: 202611,
			over: ars(over),
			onOpenSummary: undefined,
		}),
	).replace(/<[^>]+>/g, " ");

describe("the line of a closed month", () => {
	it("says what the month's verdict calls over, not the stored sum", () => {
		expect(words(15_000)).toContain("150");
		expect(words(15_000)).not.toContain("8,000");
	});

	it("says nothing went over when only envelopes without a limit were below zero", () => {
		expect(words(0)).toContain("Assigned");
		expect(words(0)).not.toContain("Over by");
	});
});
