/**
 * The completeness map (IMPLEMENTATION S3, milestone 6): every tRPC
 * procedure, keyed by its path, with either the v1 routes that do its job or
 * a written reason it has none. api-v1-completeness.test.ts fails on a
 * procedure missing from here, on a key that names no procedure and on a
 * route that is not in the contract. This is the only list of reasons.
 *
 * Reason kinds:
 * - internal: stays on tRPC or better-auth for good (auth email flows, guest
 *   sessions, claim and unsubscribe tokens).
 * - web-only: a web screen's own helper or diagnostic that no other client
 *   needs.
 * - superseded: the web has moved to a different procedure; the v1 route that
 *   replaces it is named in the reason.
 * - g5-platform: built by the platform agent (tokens, devices, webhooks, the
 *   events feed); lands with that branch.
 * - gap: a real product feature with no v1 route yet. Listed on purpose, so
 *   the gap is a decision and not a surprise.
 */

export type ReasonKind =
	| "internal"
	| "web-only"
	| "superseded"
	| "g5-platform"
	| "gap";

export type Entry =
	| { readonly routes: readonly string[] }
	| { readonly kind: ReasonKind; readonly why: string };

const to = (...routes: string[]): Entry => ({ routes });
const because = (kind: ReasonKind, why: string): Entry => ({ kind, why });
const internal = (why: string) => because("internal", why);
const webOnly = (why: string) => because("web-only", why);
const superseded = (why: string) => because("superseded", why);
const gap = (why: string) => because("gap", why);

/** `POST /x` and its preview twin `POST /x/preview`. */
const withPreview = (route: string): Entry => to(route, `${route}/preview`);

const GUEST = "guest sessions and public project pages stay on tRPC";
const AUTH_MAIL =
	"an auth email flow, handled by better-auth and the web pages";
const CLAIM_TOKEN = "a claim token flow, opened from a link";

/** The envelope budget: one entry per procedure, plus its Preview twin. */
function envelope(): Record<string, Entry> {
	const pairs: Record<string, string> = {
		applyDraft: "POST /budget/drafts/{draftId}/apply",
		applyRuleToMonth: "POST /budget/rules/{ruleId}/apply",
		archiveEnvelope: "POST /budget/envelopes/{envelopeId}/archive",
		assign: "POST /budget/assign",
		carryOverspend: "POST /budget/carry-overspend",
		confirmStartingMoney: "POST /budget/starting-money",
		cover: "POST /budget/cover",
		createEnvelope: "POST /budget/envelopes",
		fixNegative: "POST /budget/fix-negative",
		forgive: "POST /budget/forgive",
		fundPlanNow: "POST /budget/drafts/{draftId}/fund-now",
		mergeEnvelopes: "POST /budget/merge-envelopes",
		move: "POST /budget/move",
		reconcile: "POST /budget/reconcile",
		recordDebtPayment: "POST /budget/debt-payments",
		reset: "POST /budget/reset",
		resolveHidden: "POST /budget/hidden-rows/resolve",
		revertHidden: "POST /budget/hidden-rows/revert",
		revertLimit: "POST /budget/limits/revert",
		revertStyle: "POST /budget/style/revert",
		setBookPeriod: "POST /budget/period",
		setLimit: "POST /budget/limits",
		setProjectRouting: "POST /budget/project-routing",
		setShareCategory: "POST /budget/share-category",
		setStyle: "POST /budget/style",
		setTarget: "POST /budget/envelopes/{envelopeId}/target",
		setup: "POST /budget/setup",
		unapplyDraft: "POST /budget/drafts/{draftId}/unapply",
		undo: "POST /budget/undo",
		undoChange: "POST /budget/changes/{id}/undo",
		undoSetup: "POST /budget/undo",
		unforgive: "POST /budget/unforgive",
		usePlan: "POST /budget/use-plan",
		welcomeBack: "POST /budget/welcome-back",
	};
	const out: Record<string, Entry> = {};
	for (const [name, route] of Object.entries(pairs)) {
		out[`envelope.${name}`] = to(route);
		out[`envelope.${name}Preview`] = to(`${route}/preview`);
	}
	const plain: Record<string, Entry> = {
		acknowledgeMonth: to("POST /budget/months/acknowledge"),
		afford: to("GET /budget/afford"),
		archiveRule: to("DELETE /budget/rules/{id}"),
		bankCheck: to("GET /budget/bank-check"),
		coverSources: to("GET /budget/cover-sources"),
		createRule: to("POST /budget/rules"),
		discardDraft: to("POST /budget/drafts/{draftId}/discard"),
		dismissMigrationNotice: to("POST /budget/migration/dismiss"),
		drafts: to("GET /budget/drafts"),
		exportBudget: to("GET /budget/export"),
		fillFromTargets: to("GET /budget/fill-from-targets"),
		getMonth: to("GET /budget/month"),
		hiddenRows: to("GET /budget/hidden-rows"),
		history: to("GET /budget/history"),
		insights: gap(
			"the Budget page's spending against plan, over and under envelopes and the monthly trend; no other client shows it yet",
		),
		interestEstimate: to("GET /budget/debts/{liabilityId}/interest-estimate"),
		leftToSpend: to("GET /budget/left-to-spend"),
		monthSummary: to("GET /budget/month-summary"),
		owed: to("GET /budget/owed"),
		pause: to("POST /budget/pause"),
		payoffPlan: to("GET /budget/payoff-plan"),
		payoffProject: to("GET /budget/payoff-projection"),
		planCost: to("GET /budget/plan-cost"),
		planFill: to("GET /budget/plan-fill"),
		previewDraft: to("GET /budget/drafts/{draftId}/outcome"),
		removeAdjustment: to("DELETE /budget/adjustments/{expenseId}"),
		removeAdjustmentPreview: to("POST /budget/adjustments/{expenseId}/preview"),
		reorderRules: to("POST /budget/rules/reorder"),
		resume: to("POST /budget/resume"),
		revertPayoffPlan: withPreview("POST /budget/payoff-plan/revert"),
		rules: to("GET /budget/rules"),
		saveDraft: to("POST /budget/drafts"),
		savePayoffPlan: to(
			"PUT /budget/payoff-plan",
			"POST /budget/payoff-plan/preview",
		),
		setDebtTerms: to(
			"PUT /budget/debts/{assetAccountId}/terms",
			"POST /budget/debts/{assetAccountId}/terms/preview",
		),
		setGroupTarget: to(
			"PUT /budget/groups/{groupId}/target",
			"POST /budget/groups/{groupId}/target/preview",
		),
		setupPreset: to("GET /budget/setup-preset"),
		unroutedShares: to("GET /budget/unrouted-shares"),
		updateEnvelope: to("PATCH /budget/envelopes/{envelopeId}"),
		updateEnvelopePreview: to("POST /budget/envelopes/{envelopeId}/preview"),
		updateRule: to("PATCH /budget/rules/{id}"),
		verdict: to("GET /budget/verdict"),
		welcomeBackState: to("GET /budget/welcome-back"),
		yearView: to("GET /budget/year"),
	};
	for (const [name, entry] of Object.entries(plain))
		out[`envelope.${name}`] = entry;
	return out;
}

export const COMPLETENESS: Readonly<Record<string, Entry>> = {
	// ── admin ────────────────────────────────────────────────────────────
	"admin.deleteGuestSession": webOnly(
		"cleanup of guest sessions, which list names other users typed; guests stay on tRPC",
	),
	"admin.deleteShadowProfile": webOnly(
		"cleanup of shadow profiles, which list names other users typed",
	),
	"admin.deleteUser": to("DELETE /admin/users/{id}"),
	"admin.disableUser": to("POST /admin/users/{id}/disable"),
	"admin.enableUser": to("POST /admin/users/{id}/enable"),
	"admin.generatePasswordResetLink": webOnly(
		"hands a reset secret to an admin; credentials are not issued over API tokens",
	),
	"admin.getAiSettings": to("GET /admin/ai-settings"),
	"admin.getAiUsageStats": to("GET /admin/ai-usage"),
	"admin.getAuditLogPrivacyMode": to("GET /admin/settings"),
	"admin.getBackupStatus": to("GET /admin/backups"),
	"admin.getEventLogs": to("GET /admin/event-logs"),
	"admin.getEventLogsCursor": to("GET /admin/event-logs"),
	"admin.getOverview": webOnly(
		"the figures at the top of the web admin page; stats and backups have their routes",
	),
	"admin.getServerStats": to("GET /admin/stats"),
	"admin.getSettings": to("GET /admin/settings"),
	"admin.getStats": to("GET /admin/stats"),
	"admin.listGuestSessions": webOnly(
		"lists guest sessions with names other users typed; guests stay on tRPC",
	),
	"admin.listShadowProfiles": webOnly(
		"lists shadow profiles with names other users typed",
	),
	"admin.listUsers": to("GET /admin/users"),
	"admin.markEmailVerified": to("PUT /admin/users/{id}/email-verified"),
	"admin.removeUserAvatar": to("DELETE /admin/users/{id}/avatar"),
	"admin.resetPassword": webOnly(
		"returns a new password to an admin; credentials are not issued over API tokens",
	),
	"admin.sendTestEmail": webOnly("an SMTP check button in the admin screen"),
	"admin.setUserAiAccess": to("PUT /admin/users/{id}/ai-access"),
	"admin.toggleEmailVerification": to("PUT /admin/users/{id}/email-verified"),
	"admin.triggerBackup": to("POST /admin/backups"),
	"admin.updateAiSettings": to("PATCH /admin/ai-settings"),
	"admin.updateSettings": to("PATCH /admin/settings"),

	// ── auditLog (shared expense history and project activity) ───────────
	"auditLog.markTransactionSeen": to("POST /shared-expenses/{id}/seen"),
	"auditLog.projectActivityFeed": to("GET /projects/{id}/activity"),
	"auditLog.projectActivityFilters": to("GET /projects/{id}/activity/filters"),
	"auditLog.projectsLastActivity": to("GET /projects/last-activity"),
	"auditLog.transactionHistory": to("GET /shared-expenses/{id}/history"),
	"auditLog.transactionRevisionSummary": to("GET /shared-expenses/revisions"),

	// ── auth ─────────────────────────────────────────────────────────────
	"auth.confirmEmailChange": internal(AUTH_MAIL),
	"auth.getAppFeatures": to("GET /server-info"),
	"auth.recordConsent": to("POST /me/consent"),
	// The phone asks for a code by email and swaps it for a recovery token; the
	// web request and the reset link stay on tRPC and the web page.
	"auth.requestPasswordReset": to("POST /auth/password-reset"),
	"auth.resendVerificationEmail": internal(AUTH_MAIL),
	// A keyed account sets a new password with its recovery key from the link in
	// the reset email, through three public routes; the plain reset stays on
	// tRPC and the web page.
	"auth.resetPassword": to(
		"POST /auth/password-reset/code",
		"POST /auth/recovery/check",
		"POST /auth/recovery/begin",
		"POST /auth/recovery",
	),
	"auth.revertEmailChange": internal(AUTH_MAIL),
	"auth.verifyEmail": internal(AUTH_MAIL),

	// ── billing periods ──────────────────────────────────────────────────
	"billingPeriod.closeCurrent": to("POST /projects/{id}/billing-periods/close"),
	"billingPeriod.detail": to("GET /projects/{id}/billing-periods/{periodId}"),
	"billingPeriod.list": to("GET /projects/{id}/billing-periods"),
	"billingPeriod.settlePeriod": to(
		"POST /projects/{id}/billing-periods/{periodId}/settle",
	),
	"billingPeriod.updateLabel": to(
		"PATCH /projects/{id}/billing-periods/{periodId}",
	),

	// ── legacy per-category budget ───────────────────────────────────────

	// ── categories ───────────────────────────────────────────────────────
	"categories.create": to("POST /categories"),
	"categories.getAll": to("GET /categories"),
	"categories.previewRemove": to(
		"POST /categories/{id}/delete/preview",
		"POST /categories/{id}/merge/preview",
	),
	"categories.remove": to(
		"DELETE /categories/{id}",
		"POST /categories/{id}/merge",
	),
	"categories.restore": to(
		"POST /categories/undo",
		"POST /categories/undo/preview",
	),
	"categories.update": to("PATCH /categories/{id}"),

	// ── claim ────────────────────────────────────────────────────────────
	"claim.claimByToken": internal(CLAIM_TOKEN),
	"claim.generateLink": to("POST /people/shadow/{id}/claim-link"),
	"claim.info": internal(CLAIM_TOKEN),
	"claim.linkGuestToGhost": internal(GUEST),
	"claim.projectGhosts": internal(GUEST),

	// ── corrections ──────────────────────────────────────────────────────
	"corrections.askToFix.preview": to(
		"POST /shared-expenses/{id}/fix-requests/preview",
	),
	"corrections.askToFix.save": to("POST /shared-expenses/{id}/fix-requests"),
	"corrections.cancelFix.preview": to("POST /fix-requests/{id}/cancel/preview"),
	"corrections.cancelFix.save": to("POST /fix-requests/{id}/cancel"),
	"corrections.correct.preview": to(
		"POST /shared-expenses/{id}/corrections/preview",
	),
	"corrections.correct.save": to("POST /shared-expenses/{id}/corrections"),
	"corrections.fixRequests": to("GET /shared-expenses/{id}/fix-requests"),
	// Forgive is one mutation that the budget routes already carry.
	"corrections.forgive.preview": to("POST /budget/forgive/preview"),
	"corrections.forgive.save": to("POST /budget/forgive"),
	"corrections.lockStates": to("GET /shared-expenses/lock-states"),
	"corrections.respondToFix.preview": to(
		"POST /fix-requests/{id}/respond/preview",
	),
	"corrections.respondToFix.save": to("POST /fix-requests/{id}/respond"),
	// The undo twins of the three writes above share one token route.
	"corrections.restoreFix.preview": to("POST /corrections/undo/preview"),
	"corrections.restoreFix.save": to("POST /corrections/undo"),
	"corrections.undoCorrection.preview": to("POST /corrections/undo/preview"),
	"corrections.undoCorrection.save": to("POST /corrections/undo"),
	"corrections.unforgive.preview": to("POST /budget/unforgive/preview"),
	"corrections.unforgive.save": to("POST /budget/unforgive"),
	"corrections.withdrawFix.preview": to("POST /corrections/undo/preview"),
	"corrections.withdrawFix.save": to("POST /corrections/undo"),

	// ── old home dashboard ───────────────────────────────────────────────

	// ── admin access log ─────────────────────────────────────────────────
	"adminAccess.list": gap(
		"the admin access log is on the web Settings screen; the phone apps show it with their Security screen later",
	),

	// ── approved devices (platform) ──────────────────────────────────────
	"deviceSession.disconnect": because(
		"g5-platform",
		"approved devices are listed and disconnected with the platform tokens",
	),
	"deviceSession.list": because(
		"g5-platform",
		"approved devices are listed and disconnected with the platform tokens",
	),

	// ── add sheets ───────────────────────────────────────────────────────
	"entry.catalog": to("GET /entry/catalog"),
	"entry.defaultRateTypes": to("GET /entry/default-rate-types"),
	"entry.expense.categorize.preview": to(
		"POST /expenses/bulk-category/preview",
	),
	"entry.expense.categorize.save": to("POST /expenses/bulk-category"),
	"entry.expense.create.preview": to("POST /expenses/preview"),
	"entry.expense.create.save": to("POST /expenses"),
	"entry.expense.delete.preview": to("POST /expenses/{id}/delete/preview"),
	"entry.expense.delete.save": to("DELETE /expenses/{id}"),
	"entry.expense.get": to("GET /expenses/{id}"),
	"entry.expense.restore.preview": to("POST /expenses/undo/preview"),
	"entry.expense.restore.save": to("POST /expenses/undo"),
	"entry.expense.revert.preview": to("POST /expenses/undo/preview"),
	"entry.expense.revert.save": to("POST /expenses/undo"),
	"entry.expense.update.preview": to("POST /expenses/{id}/preview"),
	"entry.expense.update.save": to("PUT /expenses/{id}"),
	"entry.projectMembers": to("GET /projects/{id}/members"),
	"entry.rateOptions": to("GET /entry/rate-options"),
	"entry.setDefaultRateType": to(
		"PUT /entry/default-rate-types/{homeCurrency}",
	),
	"entry.shared.create.preview": to("POST /shared-expenses/preview"),
	"entry.shared.create.save": to("POST /shared-expenses"),
	"entry.shared.delete.preview": to(
		"POST /shared-expenses/{id}/delete/preview",
	),
	"entry.shared.delete.save": to("DELETE /shared-expenses/{id}"),
	"entry.shared.restore.preview": to("POST /shared-expenses/undo/preview"),
	"entry.shared.restore.save": to("POST /shared-expenses/undo"),
	"entry.shared.revert.preview": to("POST /shared-expenses/undo/preview"),
	"entry.shared.revert.save": to("POST /shared-expenses/undo"),
	"entry.shared.update.preview": to("POST /shared-expenses/{id}/preview"),
	"entry.shared.update.save": to("PUT /shared-expenses/{id}"),
	"entry.sharedAuthor": to("GET /shared-expenses/{id}"),
	"entry.transfer.preview": to("POST /transfers/preview"),
	"entry.transfer.save": to("POST /transfers"),

	// ── envelope budget ──────────────────────────────────────────────────
	...envelope(),

	// ── exchange rates ───────────────────────────────────────────────────
	"exchangeRate.getAllRates": to("GET /rates"),
	"exchangeRate.getLastSync": to("GET /rates/sync-status"),
	"exchangeRate.getRate": to("GET /rates/{currency}/best"),
	"exchangeRate.getRatesForCurrency": to("GET /rates/{currency}/history"),
	"exchangeRate.history": to("GET /rates/{currency}/series"),
	"exchangeRate.spending": to("GET /currencies/{currency}/spending"),
	"exchangeRate.syncNow": to("POST /rates/sync"),

	// ── expenses ─────────────────────────────────────────────────────────
	"expense.checkDuplicate": to("GET /expenses/duplicates"),
	"expense.createExpense": to("POST /expenses"),
	"expense.deleteExpense": to("DELETE /expenses/{id}"),
	"expense.exportCsv": to("POST /exports/jobs"),
	"expense.getExpense": to("GET /expenses/{id}"),
	"expense.getExpensesByDate": to("GET /expenses"),
	"expense.getFilterOptions": superseded(
		"the filter bar builds its options from /categories, /currencies and /people",
	),
	"expense.importExpenses": superseded(
		"replaced by POST /imports/jobs and its finalize route",
	),
	"expense.listFinalized": to("GET /expenses"),
	"expense.listSharedParticipations": superseded(
		"shared entries are part of GET /expenses",
	),
	"expense.listV2": to("GET /expenses"),
	"expense.rowV2": to("GET /expenses/row"),
	"expense.titleSuggestions": to("GET /expenses/title-suggestions"),
	"expense.updateExpense": to("PUT /expenses/{id}"),

	// ── exports ──────────────────────────────────────────────────────────
	"exportData.allData": to("POST /exports/jobs"),
	"exportData.exportBillingPeriodSummary": to("POST /exports/jobs"),
	"exportData.exportPersonHistory": to("POST /exports/jobs"),
	"exportData.exportPersonPdf": to("POST /exports/jobs"),
	"exportData.exportPersonSettlementPlan": to("POST /exports/jobs"),
	"exportData.exportProjectExpenses": to("POST /exports/jobs"),
	"exportData.exportProjectPdf": to("POST /exports/jobs"),
	"exportData.exportSettlementPlan": to("POST /exports/jobs"),

	// ── feedback ─────────────────────────────────────────────────────────
	"feedback.addNote": to("PUT /admin/feedback/{id}/note"),
	"feedback.delete": to("DELETE /admin/feedback/{id}"),
	"feedback.deleteErrorReport": to("DELETE /admin/error-reports/{id}"),
	"feedback.errorReports": to("GET /admin/error-reports"),
	"feedback.list": to("GET /admin/feedback"),
	"feedback.submit": to("POST /feedback"),
	"feedback.unreadCount": to("GET /admin/feedback"),
	"feedback.updateStatus": to("PUT /admin/feedback/{id}/status"),

	// ── guests ───────────────────────────────────────────────────────────
	"guest.deleteMyData": internal(GUEST),
	"guest.joinWithAccount": to("POST /projects/join"),
	"guest.register": internal(GUEST),
	"guest.resume": internal(GUEST),
	"guest.validateLink": internal(GUEST),

	// ── home ─────────────────────────────────────────────────────────────
	"home.glance": to("GET /figures/glance"),
	"home.needsYou": to("GET /needs-you"),
	"home.snoozeNeedsYou": to("POST /needs-you/snoozes"),
	"home.unsnoozeNeedsYou": to("DELETE /needs-you/snoozes/{itemId}"),

	// ── imports ──────────────────────────────────────────────────────────
	"importQueue.cancelJob": to("POST /imports/jobs/{id}/cancel"),
	"importQueue.commit": to("POST /imports/jobs/{id}/finalize"),
	"importQueue.commitPreview": to("POST /imports/jobs/{id}/finalize/preview"),
	"importQueue.createJob": to("POST /imports/jobs"),
	"importQueue.deleteJob": to("DELETE /imports/jobs/{id}"),
	"importQueue.getGlobalStats": to("GET /admin/stats"),
	"importQueue.recent": to("GET /imports/jobs"),
	"importQueue.review": to("GET /imports/jobs/{id}/review"),
	"importQueue.undo": to("POST /imports/jobs/{id}/undo"),

	// ── insights ─────────────────────────────────────────────────────────
	"insights.cashflow": to("GET /figures/insights/cashflow"),
	"insights.firstDay": to("GET /figures/first-day"),
	"insights.months": to("GET /figures/insights/months"),
	"insights.summary": to("GET /figures/insights/summary"),
	"insights.ytd": to("GET /figures/insights/ytd"),

	// ── invite codes ─────────────────────────────────────────────────────
	"invite.delete": to("DELETE /admin/invite-codes/{id}"),
	"invite.deleteUserCode": to("DELETE /invite-codes/{id}"),
	"invite.generate": to("POST /admin/invite-codes"),
	"invite.generateUserCode": to("POST /invite-codes"),
	"invite.list": to("GET /admin/invite-codes"),
	"invite.listUserCodes": to("GET /invite-codes"),
	"invite.validate": internal(
		"the public sign-up check, slowed on purpose against guessing",
	),

	// ── notifications ────────────────────────────────────────────────────
	"notification.getPreferences": to("GET /notifications/preferences"),
	"notification.list": to("GET /notifications"),
	"notification.markAllRead": to("POST /notifications/read-all"),
	"notification.markRead": to("POST /notifications/{id}/read"),
	"notification.unreadCount": to("GET /notifications/unread-count"),
	"notification.unsubscribe": internal("an unsubscribe link from an email"),
	"notification.unsubscribeAll": internal("an unsubscribe link from an email"),
	"notification.updatePreferences": to("PUT /notifications/preferences"),

	// ── payment methods ──────────────────────────────────────────────────
	"paymentMethod.list": to("GET /payment-methods"),
	"paymentMethod.match": to("GET /people/{type}/{id}/payment-methods"),
	"paymentMethod.upsert": to("PUT /payment-methods"),

	// ── people ───────────────────────────────────────────────────────────
	"people.createShadow": to("POST /people"),
	"people.frequentSplitPartners": to("GET /people/frequent"),
	"people.list": to("GET /people"),
	"people.overview": to("GET /people"),
	"people.page": to("GET /people/{type}/{id}"),
	"people.search": to("GET /search"),
	"people.settleContext": to("GET /people/{type}/{id}/settle"),
	"people.undoPayment": to("POST /payments/undo"),
	"people.updateShadow": to("PATCH /people/shadow/{id}"),

	// ── view settings ────────────────────────────────────────────────────
	"preferences.deleteAnalyticsCategoryPreference": to(
		"DELETE /settings/category-preferences/{categoryId}",
	),
	"preferences.getAnalyticsCategoryPreferenceMap": to(
		"GET /settings/category-preferences",
	),
	"preferences.getAnalyticsCategoryPreferences": to(
		"GET /settings/category-preferences",
	),
	"preferences.getFavoriteCurrencies": to("GET /settings/favorite-rates"),
	"preferences.getFavoriteExchangeRateIds": to("GET /settings/favorite-rates"),
	"preferences.getFavoriteExchangeRates": to("GET /settings/favorite-rates"),
	"preferences.getPageSettings": to("GET /settings/pages/{page}"),
	"preferences.toggleFavoriteExchangeRate": to(
		"POST /settings/favorite-rates",
		"DELETE /settings/favorite-rates/{exchangeRateId}",
	),
	"preferences.updateAnalyticsCategoryPreference": to(
		"PUT /settings/category-preferences/{categoryId}",
	),
	"preferences.updatePageSettings": to("PATCH /settings/pages/{page}"),

	// ── profile ──────────────────────────────────────────────────────────
	"profile.cancelPendingEmailChange": to("DELETE /profile/pending-email"),
	// An account with protection keys changes its password through the two
	// protection routes; the plain route refuses it with protected_password.
	// keys/open is the read that step one and the unlock share: no web
	// procedure has it, a device opens its wraps with it. recovery-key is
	// Make new key, a protection-keys route with no web procedure either.
	"profile.changePassword": to(
		"POST /me/password",
		"POST /me/protection/password/begin",
		"POST /me/protection/password",
		"POST /me/protection/keys/open",
		"POST /me/protection/recovery-key",
	),
	"profile.getBackgroundSettings": to("GET /profile/background"),
	"profile.getLifetimeStats": to("GET /profile/stats"),
	"profile.getMyAvatar": to("GET /profile"),
	"profile.getPendingEmail": to("GET /profile"),
	"profile.moveSignIn": webOnly(
		"takes the typed password of an account that has not moved; the app never sends one",
	),
	"profile.publicProfile": webOnly("the public profile web page"),
	"profile.saveBackgroundSettings": to("PUT /profile/background"),
	"profile.update": to("PATCH /profile"),

	// ── projects ─────────────────────────────────────────────────────────
	"project.addParticipant": to("POST /projects/{id}/members"),
	"project.balancesFromPerspective": superseded(
		"the legacy People and Balances tabs; GET /projects/{id}/summary has every member's Paid, Share, Received, Sent and Balance, and GET /people/{type}/{id}/ledger the pairwise expenses",
	),
	"project.create": to("POST /projects"),
	"project.createMagicLink": to("POST /projects/{id}/magic-links"),
	"project.delete": to("DELETE /projects/{id}", "POST /projects/{id}/preview"),
	"project.detail": to("GET /projects/{id}"),
	"project.list": to("GET /projects"),
	"project.listExpenses": to("GET /projects/{id}/expenses"),
	"project.listMagicLinks": to("GET /projects/{id}/magic-links"),
	"project.listView": to("GET /projects"),
	"project.membersOn": to("GET /projects/{id}/members"),
	"project.membershipDatesPreview": to(
		"POST /projects/{id}/members/{type}/{personId}/dates/preview",
	),
	"project.pageView": to("GET /projects/{id}"),
	"project.participantBalances": to("GET /projects/{id}/summary"),
	"project.publicPageView": internal(GUEST),
	"project.rebalanceExpenses": withPreview("POST /projects/{id}/rebalance"),
	"project.rebalanceableExpenses": to("GET /projects/{id}/rebalance"),
	"project.removeParticipant": to(
		"DELETE /projects/{id}/members/{type}/{personId}",
	),
	"project.resetMagicLink": to("POST /projects/{id}/magic-links/reset"),
	"project.revokeMagicLink": to("DELETE /projects/{id}/magic-links/{linkId}"),
	"project.setMembershipDates": to(
		"PUT /projects/{id}/members/{type}/{personId}/dates",
	),
	"project.settleAll": to("POST /projects/{id}/settle-all"),
	"project.settleAllPreview": to("POST /projects/{id}/settle-all/preview"),
	"project.settleAllUndo": to("POST /projects/{id}/settle-all/undo"),
	"project.sharedPageView": internal(GUEST),
	"project.settlementPlan": to("GET /projects/{id}/settle-all/plan"),
	"project.summary": to("GET /projects/{id}/summary"),
	"project.transferOwnership": to("POST /projects/{id}/ownership"),
	"project.update": to("PATCH /projects/{id}"),
	"project.updateAnalyticsExclusion": to(
		"PUT /projects/{id}/analytics-exclusion",
	),
	"project.updateParticipantRole": to(
		"PUT /projects/{id}/members/{type}/{personId}/role",
	),

	// ── recurring ────────────────────────────────────────────────────────
	"recurring.confirmAndCreate": withPreview("POST /recurring/{id}/confirm"),
	"recurring.create": to("POST /recurring"),
	"recurring.delete.preview": to("POST /recurring/{id}/delete/preview"),
	"recurring.delete.save": to("DELETE /recurring/{id}"),
	"recurring.get": to("GET /recurring/{id}"),
	"recurring.getPendingConfirmation": to("GET /needs-you"),
	"recurring.list": to("GET /recurring"),
	"recurring.listView": to("GET /recurring", "GET /recurring/summary"),
	"recurring.restore.preview": to("POST /recurring/delete/undo/preview"),
	"recurring.restore.save": to("POST /recurring/delete/undo"),
	"recurring.skip": withPreview("POST /recurring/{id}/skip"),
	"recurring.unconfirm": to("POST /recurring/undo"),
	"recurring.unskip": to("POST /recurring/skip/undo"),
	"recurring.update": to("PATCH /recurring/{id}"),

	// ── settings ─────────────────────────────────────────────────────────
	"settings.getAiStatus": to("GET /settings/ai-status"),
	"settings.getGeneral": to("GET /settings"),
	"settings.getInviteOnlyEnabled": to("GET /server-info"),
	"settings.updateGeneral": to("PATCH /settings"),

	// ── settle up ────────────────────────────────────────────────────────
	"settlement.create": superseded("replaced by POST /payments"),
	"settlement.paymentConfirm": to("POST /payments/{id}/confirm"),
	"settlement.paymentConfirmPreview": to("POST /payments/{id}/confirm/preview"),
	"settlement.paymentPreview": to("POST /payments/preview"),
	"settlement.paymentRecord": to("POST /payments"),
	"settlement.paymentUnconfirm": to("POST /payments/undo"),
	"settlement.paymentUnconfirmPreview": to("POST /payments/undo/preview"),
	"settlement.reject": to("POST /payments/{id}/not-received"),
	"settlement.requestPayment": to("POST /people/{type}/{id}/remind"),
	"settlement.settleAll": superseded(
		"POST /payments with amount null pays everything owed to the person, allocated across projects and currencies in one payment",
	),

	// ── shared expenses ──────────────────────────────────────────────────
	"sharedTransaction.canModify": to("GET /shared-expenses/{id}"),
	"sharedTransaction.create": to("POST /shared-expenses"),
	"sharedTransaction.delete": to("DELETE /shared-expenses/{id}"),
	"sharedTransaction.getById": to("GET /shared-expenses/{id}"),
	"sharedTransaction.update": to("PUT /shared-expenses/{id}"),

	// ── old stats ────────────────────────────────────────────────────────

	// ── system ───────────────────────────────────────────────────────────
	"system.checkImporterStatus": webOnly("a diagnostic banner in the web app"),
	"system.checkSidecarStatus": webOnly("a diagnostic banner in the web app"),
	"system.getAutoPostStatus": webOnly("a diagnostic row on the web admin page"),
	"system.getFeatureFlags": to("GET /server-info"),
	"system.getWorkerStatus": webOnly("a diagnostic banner in the web app"),

	// ── account ──────────────────────────────────────────────────────────
	"user.deleteAccount": to("POST /me/deletion"),
	"user.previewAccountDeletion": to("GET /me/deletion"),
	"user.updateProfile": to("PATCH /profile"),

	// ── verification of shared expenses ──────────────────────────────────
	"verification.answer.preview": to(
		"POST /shared-expenses/{id}/accept/preview",
		"POST /shared-expenses/{id}/reject/preview",
	),
	"verification.answer.save": to(
		"POST /shared-expenses/{id}/accept",
		"POST /shared-expenses/{id}/reject",
	),
	"verification.bulkAccept": to("POST /shared-expenses/accept"),
	"verification.outgoing": to("GET /shared-expenses/outgoing"),
	"verification.queue": to("GET /needs-you"),
	"verification.restoreAnswer.preview": to(
		"POST /shared-expenses/undo/preview",
	),
	"verification.restoreAnswer.save": to("POST /shared-expenses/undo"),
	"verification.removeSelf": withPreview(
		"POST /shared-expenses/{id}/remove-me",
	),

	// ── wealth ───────────────────────────────────────────────────────────
	"wealth.accounts.defaults": to("GET /accounts/defaults"),
	"wealth.accounts.order": to("GET /accounts/order"),
	"wealth.accounts.revertBalanceUpdate.preview": to(
		"POST /accounts/undo/preview",
	),
	"wealth.accounts.revertBalanceUpdate.save": to("POST /accounts/undo"),
	"wealth.accounts.revertRateType.preview": to("POST /accounts/undo/preview"),
	"wealth.accounts.revertRateType.save": to("POST /accounts/undo"),
	"wealth.accounts.row": to("GET /accounts/{id}"),
	"wealth.accounts.setDefault": to("PUT /accounts/defaults/{currency}"),
	"wealth.accounts.setOrder": to("PUT /accounts/order"),
	"wealth.accounts.setRateType.preview": to(
		"POST /accounts/{id}/rate-type/preview",
	),
	"wealth.accounts.setRateType.save": to("POST /accounts/{id}/rate-type"),
	"wealth.accounts.view": to("GET /accounts/{id}"),
	"wealth.closeAsset": to("POST /accounts/{id}/close"),
	"wealth.createAsset": to("POST /accounts"),
	"wealth.deleteAssetPermanently": to("POST /accounts/{id}/delete"),
	"wealth.exportCsv": to("GET /accounts/export"),
	"wealth.figures": to("GET /accounts/net-worth"),
	"wealth.getDashboard": to(
		"GET /accounts",
		"GET /accounts/net-worth",
		"GET /accounts/summary",
	),
	"wealth.getRunwayStats": to("GET /accounts/runway"),
	"wealth.setAssetIcon": gap(
		"setting an account's logo or monogram color; GET /accounts already returns the icon, and the web is the only client that sets it",
	),
	"wealth.importAssets": superseded(
		"a web CSV helper that creates or edits each account without a preview or an undo; the app does the same row by row with POST /accounts and PUT /accounts/{id}, which preview and undo",
	),
	"wealth.income.add.preview": to("POST /income/preview"),
	"wealth.income.add.save": to("POST /income"),
	"wealth.income.confirmRecurring.preview": to(
		"POST /recurring/{id}/confirm/preview",
	),
	"wealth.income.confirmRecurring.save": to("POST /recurring/{id}/confirm"),
	"wealth.income.delete.preview": to("POST /income/{id}/preview"),
	"wealth.income.delete.save": to("DELETE /income/{id}"),
	"wealth.income.moveIn.preview": to("POST /income/move-in/preview"),
	"wealth.income.moveIn.save": to("POST /income/move-in"),
	"wealth.income.recreate.preview": to("POST /income/undo/preview"),
	"wealth.income.recreate.save": to("POST /income/undo"),
	"wealth.income.unconfirmRecurring.preview": to(
		"POST /recurring/undo/preview",
	),
	"wealth.income.unconfirmRecurring.save": to("POST /recurring/undo"),
	"wealth.income.undoMoveIn.preview": to("POST /income/undo/preview"),
	"wealth.income.undoMoveIn.save": to("POST /income/undo"),
	"wealth.reopenAsset": to("POST /accounts/{id}/reopen"),
	"wealth.transfers.create.preview": to("POST /transfers/preview"),
	"wealth.transfers.create.save": to("POST /transfers"),
	"wealth.transfers.delete.preview": to("POST /transfers/{id}/preview"),
	"wealth.transfers.delete.save": to("DELETE /transfers/{id}"),
	"wealth.transfers.recreate.preview": to("POST /transfers/undo/preview"),
	"wealth.transfers.recreate.save": to("POST /transfers/undo"),
	"wealth.updateAsset": to("PUT /accounts/{id}"),
	"wealth.updateAssetBalance": to("POST /accounts/{id}/balance"),
	"writes.ask": webOnly(
		"asks what became of a money sheet's save that got no answer; on v1 the write itself is that question, with Idempotency-Replay-Only",
	),
};
