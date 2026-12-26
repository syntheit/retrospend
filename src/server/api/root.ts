import { adminRouter } from "~/server/api/routers/admin";
import { adminAccessRouter } from "~/server/api/routers/admin-access";
import { adminOverviewRouter } from "~/server/api/routers/admin-overview";
import { auditLogRouter } from "~/server/api/routers/audit-log";
import { authRouter } from "~/server/api/routers/auth";
import { billingPeriodRouter } from "~/server/api/routers/billingPeriod";
import { categoriesRouter } from "~/server/api/routers/categories";
import { claimRouter } from "~/server/api/routers/claim";
import { correctionsRouter } from "~/server/api/routers/corrections";
import { deviceSessionRouter } from "~/server/api/routers/device-session";
import { entryRouter } from "~/server/api/routers/entry";
import { envelopeRouter } from "~/server/api/routers/envelope";
import { exchangeRateRouter } from "~/server/api/routers/exchange-rate";
import { expenseRouter } from "~/server/api/routers/expense";
import { expenseV2Router } from "~/server/api/routers/expense-v2";
import { exportRouter } from "~/server/api/routers/export";
import { feedbackRouter } from "~/server/api/routers/feedback";
import { guestRouter } from "~/server/api/routers/guest";
import { homeRouter } from "~/server/api/routers/home";
import { importQueueRouter } from "~/server/api/routers/import-queue";
import { importV2Router } from "~/server/api/routers/import-v2";
import { insightsRouter } from "~/server/api/routers/insights";
import { inviteRouter } from "~/server/api/routers/invite";
import { notificationRouter } from "~/server/api/routers/notification";
import { paymentMethodRouter } from "~/server/api/routers/paymentMethod";
import { peopleRouter } from "~/server/api/routers/people";
import { preferencesRouter } from "~/server/api/routers/preferences";
import { profileRouter } from "~/server/api/routers/profile";
import { projectRouter } from "~/server/api/routers/project";
import { recurringRouter } from "~/server/api/routers/recurring";
import { recurringDeleteRouter } from "~/server/api/routers/recurring-delete";
import { recurringStepsRouter } from "~/server/api/routers/recurring-steps";
import { recurringViewRouter } from "~/server/api/routers/recurring-view";
import { settingsRouter } from "~/server/api/routers/settings";
import { settlementRouter } from "~/server/api/routers/settlement";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { systemRouter } from "~/server/api/routers/system";
import { userRouter } from "~/server/api/routers/user";
import { verificationRouter } from "~/server/api/routers/verification";
import { wealthRouter } from "~/server/api/routers/wealth";
import { writesRouter } from "~/server/api/routers/writes";
import {
	createCallerFactory,
	createTRPCRouter,
	mergeRouters,
} from "~/server/api/trpc";

// The v2 reads sit in their own files and join the namespaces here.
const expenseAllRouter = mergeRouters(expenseRouter, expenseV2Router);
const recurringAllRouter = mergeRouters(
	recurringRouter,
	recurringDeleteRouter,
	recurringViewRouter,
	recurringStepsRouter,
);
const importAllRouter = mergeRouters(importQueueRouter, importV2Router);
const adminAllRouter = mergeRouters(adminRouter, adminOverviewRouter);

export const appRouter = createTRPCRouter({
	admin: adminAllRouter,
	adminAccess: adminAccessRouter,
	auditLog: auditLogRouter,
	guest: guestRouter,
	auth: authRouter,
	claim: claimRouter,
	corrections: correctionsRouter,
	billingPeriod: billingPeriodRouter,
	categories: categoriesRouter,
	deviceSession: deviceSessionRouter,
	entry: entryRouter,
	envelope: envelopeRouter,
	user: userRouter,
	expense: expenseAllRouter,
	feedback: feedbackRouter,
	exchangeRate: exchangeRateRouter,
	home: homeRouter,
	exportData: exportRouter,
	importQueue: importAllRouter,
	insights: insightsRouter,
	invite: inviteRouter,
	recurring: recurringAllRouter,
	settings: settingsRouter,
	people: peopleRouter,
	project: projectRouter,
	settlement: settlementRouter,
	sharedTransaction: sharedTransactionRouter,
	verification: verificationRouter,
	profile: profileRouter,
	preferences: preferencesRouter,
	system: systemRouter,
	wealth: wealthRouter,
	writes: writesRouter,
	paymentMethod: paymentMethodRouter,
	notification: notificationRouter,
});

// export type definition of API
export type AppRouter = typeof appRouter;

/**
 * Create a server-side caller for the tRPC API.
 * @example
 * const trpc = createCaller(createContext);
 */
export const createCaller = createCallerFactory(appRouter);
