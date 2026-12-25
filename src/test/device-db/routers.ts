/** The personal groups of the v1 router. Imported once a side: device-side.ts loads its own copy. */
import { accountsRouter } from "~/server/api/v1/accounts";
import { budgetRouter } from "~/server/api/v1/budget";
import { categoriesRouter } from "~/server/api/v1/categories";
import { currenciesRouter } from "~/server/api/v1/currencies";
import { entryRouter } from "~/server/api/v1/entry";
import { expensesRouter } from "~/server/api/v1/expenses";
import { figuresRouter } from "~/server/api/v1/figures";
import { incomeRouter } from "~/server/api/v1/income";
import { needsYouRouter } from "~/server/api/v1/needs-you";
import { recurringRouter } from "~/server/api/v1/recurring";
import { searchRouter } from "~/server/api/v1/search";
import { settingsRouter } from "~/server/api/v1/settings";
import { transfersRouter } from "~/server/api/v1/transfers";
import type { Routers } from "./run-route";

export const routers: Routers = {
	accounts: accountsRouter,
	budget: budgetRouter,
	categories: categoriesRouter,
	currencies: currenciesRouter,
	entry: entryRouter,
	expenses: expensesRouter,
	figures: figuresRouter,
	income: incomeRouter,
	"needs-you": needsYouRouter,
	recurring: recurringRouter,
	search: searchRouter,
	settings: settingsRouter,
	transfers: transfersRouter,
};
