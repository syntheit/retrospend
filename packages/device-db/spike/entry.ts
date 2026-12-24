// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
// The personal v1 groups as the phone would load them: the server's own routers.
import { accountsRouter as accounts } from "~/server/api/v1/accounts";
import { activityRouter as activity } from "~/server/api/v1/activity";
import { budgetRouter as budget } from "~/server/api/v1/budget";
import { categoriesRouter as categories } from "~/server/api/v1/categories";
import { entryRouter as entry } from "~/server/api/v1/entry";
import { expensesRouter as expenses } from "~/server/api/v1/expenses";
import { figuresRouter as figures } from "~/server/api/v1/figures";
import { incomeRouter as income } from "~/server/api/v1/income";
import { needsYouRouter as needsYou } from "~/server/api/v1/needs-you";
import { recurringRouter as recurring } from "~/server/api/v1/recurring";
import { searchRouter as search } from "~/server/api/v1/search";
import { transfersRouter as transfers } from "~/server/api/v1/transfers";
export const routers: Record<string, Record<string, any>> = { accounts, activity, budget, categories, entry, expenses, figures, income, needsYou, recurring, search, transfers };
