/** The groups with a personal route, as the server registers them (server/api/v1/router.ts), and the previews of shared costs the phone has a part in. */
import { accountsRouter } from "~/server/api/v1/accounts";
import { budgetRouter } from "~/server/api/v1/budget";
import { categoriesRouter } from "~/server/api/v1/categories";
import { currenciesRouter } from "~/server/api/v1/currencies";
import { entryRouter } from "~/server/api/v1/entry";
import { expensesRouter } from "~/server/api/v1/expenses";
import { figuresRouter } from "~/server/api/v1/figures";
import { incomeRouter } from "~/server/api/v1/income";
import { needsYouRouter } from "~/server/api/v1/needs-you";
import { ownProjectRouter } from "~/server/api/v1/projects/own";
import { recurringRouter } from "~/server/api/v1/recurring";
import { searchRouter } from "~/server/api/v1/search";
import { settingsRouter } from "~/server/api/v1/settings";
import { sharedPreviewsRouter } from "~/server/api/v1/shared-expenses/previews";
import { transfersRouter } from "~/server/api/v1/transfers";

export const routers = {
	accounts: accountsRouter,
	budget: budgetRouter,
	categories: categoriesRouter,
	currencies: currenciesRouter,
	entry: entryRouter,
	expenses: expensesRouter,
	figures: figuresRouter,
	income: incomeRouter,
	"needs-you": needsYouRouter,
	projects: ownProjectRouter,
	recurring: recurringRouter,
	search: searchRouter,
	settings: settingsRouter,
	"shared-expenses": sharedPreviewsRouter,
	transfers: transfersRouter,
};
