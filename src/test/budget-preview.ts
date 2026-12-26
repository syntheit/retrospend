import {
	createBudgetFigures,
	FIGURE_HELD_FOR_OTHERS,
} from "@retrospend/domain/envelope/figures";
import type { MonthRead } from "@retrospend/domain/envelope/month-read";
import { FIGURE_NOT_PLANNED_YET } from "@retrospend/domain/envelope/verdict";
import { createFiguresRegistry } from "@retrospend/domain/figures/registry";
import { createPreviewRunner } from "~/server/services/preview/runner";

/**
 * What the server's preview says of the budget for a payment that moves nothing
 * else: by the real figures and the real runner, over no budget (`none`) or one
 * that misses a rate. For the tests of what a sheet says of it.
 */
export function budgetPreviewWith(budget: "none" | "a missing rate") {
	const month =
		budget === "none"
			? null
			: ({
					dto: { book: { style: "FLEX" }, incomplete: true },
				} as unknown as MonthRead);
	return createPreviewRunner<null>({
		figures: createFiguresRegistry(
			createBudgetFigures<null>({
				month: async () => month,
				plan: async () => null,
				debt: async () => null,
			}),
		),
		transaction: (work) => work(null),
		actor: { userId: "me" },
	}).preview(
		{
			id: "test.payment",
			touches: [FIGURE_NOT_PLANNED_YET, FIGURE_HELD_FOR_OTHERS],
			run: async () => ({
				value: null,
				undo: { kind: "revert", mutation: "test.payment", rows: [] },
			}),
		},
		null,
	);
}
