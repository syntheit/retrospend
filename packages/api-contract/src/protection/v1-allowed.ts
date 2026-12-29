/**
 * What an account with advanced protection on may call. Deny by default: a
 * route that is not named here is refused with `protected_account`, so a
 * forgotten route fails closed instead of computing over rows that moved to
 * the vault. Each entry says why it is safe.
 *
 * The rule for adding one (e2ee-f5 decision 7): every table the route reads or
 * writes is identity, settings, shared or public data, and no figure it
 * returns sums personal rows. In doubt, leave it out. The K PRs add the
 * routes they make safe. The protection block in
 * src/server/api/v1/__tests__/completeness.test.ts and
 * src/server/api/protection/__tests__/walk.test.ts keep the list honest.
 *
 * This is the one source for the v1 list: the server guard and the generated
 * openapi.json (`x-protected-account`) read it. The events feed has its own
 * list of event types (PROTECTED_FEED_TYPES in services/events/feed.ts). The
 * reasons are review notes and stay out of the published document. The list
 * has its own subpath (`@retrospend/api-contract/protection-allowed`) so the
 * mobile bundle does not carry it.
 *
 * Left out on purpose, because they are in the sealed settings record: reading
 * the general settings (GET /settings and the web's settings.getGeneral carry
 * monthly income and default accounts; the phone answers it), page settings,
 * analytics category preferences and favorite rates. PATCH /settings is here for
 * the plain columns of the user row only: the handler refuses a sealed one.
 */

/** `{ key: reason }` for several keys that share one reason. */
function entries(
	keys: readonly string[],
	reason: string,
): Record<string, string> {
	return Object.fromEntries(keys.map((key) => [key, reason]));
}

const PEOPLE = "Shared: people and what is owed between them";
const PROJECTS = "Shared: a project, its members and their costs";
const EXPENSES =
	"Shared: one split expense. An own category is refused, and a preview carries shared figures only";
const PAYMENTS =
	"Shared: a payment between two people. A preview carries shared figures only";
const FORGIVE =
	"Shared: a balance let go is a row both people see. An own envelope is refused, and the budget it reads is empty";

const ADMIN = "Admin: acts on the server and other accounts, reads no ledger";

const BY_LINK =
	"Public: acts on the token of a reset link, ignores any session sent along";

/**
 * The public routes: they answer with no session, so a protected account
 * reaches them too. A route with the public scope that is missing here is
 * refused to a protected account like any other, and a test fails.
 */
export const V1_PUBLIC: Readonly<Record<string, string>> = {
	"GET /server-info": "Public: the server's name, version and features",
	"POST /auth/prelogin":
		"Public: the key parameters an address signs in with, ignores any session",
	"POST /auth/recovery/check": BY_LINK,
	"POST /auth/recovery/begin": BY_LINK,
	"POST /auth/recovery": BY_LINK,
	"POST /auth/password-reset":
		"Public: mails a reset code to an address, ignores any session",
	"POST /auth/password-reset/code":
		"Public: trades a mailed code for a reset token, ignores any session",
};

/** API v1 routes (`METHOD /path`, as the contract names them) with a session. */
export const V1_ALLOWED: Readonly<Record<string, string>> = {
	// Identity and profile.
	"GET /me": "Identity: the signed-in account's own row",
	"GET /profile": "Identity: the profile",
	"PATCH /profile": "Identity: name, username and email",
	"DELETE /profile/pending-email": "Identity: a pending email change",
	"PUT /profile/avatar": "Identity: the profile picture",
	"DELETE /profile/avatar": "Identity: the profile picture",
	"GET /profile/background": "Display: the profile page background",
	"PUT /profile/background": "Display: the profile page background",
	"POST /me/consent": "Identity: stores the consent on the user row",
	"GET /me/deletion":
		"Identity: counts of shared projects and people the delete changes, no ledger",
	"POST /me/deletion": "Identity: leaving must stay possible",

	// Sessions, security and tokens.
	"POST /me/password": "Security: password",
	"GET /me/sessions": "Security: the account's own sessions",
	"DELETE /me/sessions/{id}":
		"Security: ends one of the account's own sessions",
	"POST /me/protection/enable":
		"Security: creates the account's own protection keys and sign-in secret",
	"GET /me/protection/keys":
		"Security: the account's own key parameters, no wraps",
	"POST /me/protection/keys/open":
		"Security: releases the account's own password-opened key wraps to a caller that proved the sign-in secret, never the recovery wrap",
	"POST /me/protection/password/begin":
		"Security: releases the account's own password wrap to a caller that proved the sign-in secret",
	"POST /me/protection/password":
		"Security: changes the account's own password and rewraps its own key, touching no data",
	"POST /me/protection/recovery-key":
		"Security: replaces the account's own recovery wrap and proof, touching no data",
	"GET /me/protection":
		"Security: the account's own protection state and the receipts its devices left",
	"POST /me/protection/on":
		"Security: turns the account's own protection on. A retry after a lost answer arrives when it is on already; it then replays the answer or is refused, and touches no row",
	"POST /me/protection/off/rows":
		"Security: holds the rows the person's own phone sends back to turn protection off, for a day at most",
	"DELETE /me/protection/off/rows": "Security: removes those rows again",
	"POST /me/protection/off":
		"Security: turns the account's own protection off with the rows its phone sent back",
	"GET /vault/changes":
		"Vault: the account's own sealed records, which only its keys open",
	"POST /vault/writes":
		"Vault: stores the account's own sealed records, which only its keys open",
	"DELETE /vault":
		"Vault: empties the account's own vault while protection is off. While it is on it is refused with `wrong_state` and deletes nothing: a phone whose turn-on got no answer learns from that that it landed",
	"GET /events":
		"Feed: the account's own events, filtered to types with no personal ids or amounts",
	"GET /tokens": "Security: the account's own access tokens",
	"POST /tokens": "Security: mints an access token",
	"DELETE /tokens/{id}": "Security: revokes an access token",

	// Devices, push registrations and notification preferences.
	"GET /push-devices": "Devices: the account's own push registrations",
	"POST /push-devices": "Devices: registers a phone for push",
	"DELETE /push-devices/{id}": "Devices: removes a push registration",
	"GET /notifications/preferences": "Settings: which notices go where",
	"PUT /notifications/preferences": "Settings: which notices go where",

	// Notices: every one is about a shared cost or project (createNotification
	// callers), and one about a personal row from before is left out.
	...entries(
		[
			"GET /notifications",
			"GET /notifications/unread-count",
			"POST /notifications/{id}/read",
			"POST /notifications/read-all",
		],
		"Shared: in-app notices about shared costs and projects",
	),

	// Plain settings on the user row.
	"PATCH /settings":
		"Settings: the plain columns of the user row; a sealed one in the body is refused before a row is read",
	"PUT /entry/default-rate-types/{homeCurrency}":
		"Settings: the preferred rate type, a plain column of the user row",

	// What the person sends to whoever runs the server.
	"POST /feedback":
		"Feedback: what the person typed into the form, the scrubbed name of the screen it was opened on, and, only when they switch it on, facts about the device and its recent scrubbed errors",
	"PUT /feedback/{id}/screenshot":
		"Feedback: the picture the person attached to it",
	"POST /error-reports": "Feedback: scrubbed error reports of the app",
	"GET /invite-codes": "Invites: the codes the account made for this server",
	"POST /invite-codes": "Invites: makes a code for this server",
	"DELETE /invite-codes/{id}": "Invites: deletes a code the account made",

	// Public rates and currency lists.
	"GET /currencies": "Public rates: the currency list",
	"GET /rates": "Public rates: shared exchange rates",
	"GET /rates/daily": "Public rates: the shared daily rates",
	"GET /rates/history": "Public rates: the shared rate history",
	"GET /rates/{currency}/history": "Public rates: one currency's history",
	"GET /rates/{currency}/best": "Public rates: the best stored rate",
	"GET /rates/sync-status": "Public rates: when the rates last synced",

	// Shared costs the phone reads and writes on the server. The person's own
	// categories and envelopes for them stay in their sealed links.
	"GET /sync/shared-rows":
		"Shared: the shared rows the phone computes from, without any category or envelope",
	...entries(
		[
			"GET /people",
			"POST /people",
			"GET /people/{type}/{id}",
			"GET /people/{type}/{id}/ledger",
			"GET /people/{type}/{id}/settle",
			"POST /people/{type}/{id}/remind",
			"GET /people/{type}/{id}/payment-methods",
			"GET /payment-methods",
			"PUT /payment-methods",
		],
		PEOPLE,
	),
	...entries(
		[
			"GET /projects",
			"POST /projects",
			"GET /projects/{id}",
			"PATCH /projects/{id}",
			"DELETE /projects/{id}",
			"POST /projects/{id}/preview",
			"POST /projects/join",
			"GET /projects/{id}/members",
			"POST /projects/{id}/members",
			"DELETE /projects/{id}/members/{type}/{personId}",
			"PUT /projects/{id}/members/{type}/{personId}/dates",
			"POST /projects/{id}/members/{type}/{personId}/dates/preview",
			"GET /projects/{id}/magic-links",
			"POST /projects/{id}/magic-links",
			"DELETE /projects/{id}/magic-links/{linkId}",
			"POST /projects/{id}/magic-links/reset",
			"GET /projects/{id}/summary",
			"GET /projects/{id}/settle-all/plan",
			"POST /projects/{id}/settle-all",
			"POST /projects/{id}/settle-all/preview",
			"POST /projects/{id}/settle-all/undo",
		],
		PROJECTS,
	),
	...entries(
		[
			"POST /shared-expenses",
			"POST /shared-expenses/preview",
			"GET /shared-expenses/{id}",
			"PUT /shared-expenses/{id}",
			"POST /shared-expenses/{id}/preview",
			"DELETE /shared-expenses/{id}",
			"POST /shared-expenses/{id}/delete/preview",
			"POST /shared-expenses/{id}/accept",
			"POST /shared-expenses/{id}/accept/preview",
			"POST /shared-expenses/{id}/reject",
			"POST /shared-expenses/{id}/reject/preview",
			"POST /shared-expenses/undo",
			"POST /shared-expenses/{id}/fix-requests",
			"POST /shared-expenses/{id}/fix-requests/preview",
			"POST /corrections/undo",
		],
		EXPENSES,
	),
	...entries(
		[
			"POST /payments",
			"POST /payments/preview",
			"POST /payments/{id}/confirm",
			"POST /payments/{id}/confirm/preview",
			"POST /payments/undo",
		],
		PAYMENTS,
	),
	...entries(
		[
			"POST /budget/forgive",
			"POST /budget/forgive/preview",
			"POST /budget/unforgive",
		],
		FORGIVE,
	),

	...entries(
		["POST /budget/undo", "POST /budget/undo/preview"],
		"Shared: takes back a balance let go. Every other budget token is refused before a row is read",
	),

	// Admin routes.
	...entries(
		[
			"POST /rates/sync",
			"GET /admin/ai-usage",
			"POST /admin/invite-codes",
			"DELETE /admin/error-reports/{id}",
			"DELETE /admin/feedback/{id}",
			"DELETE /admin/guest-sessions/{id}",
			"DELETE /admin/invite-codes/{id}",
			"DELETE /admin/shadow-profiles/{id}",
			"DELETE /admin/users/{id}",
			"POST /admin/users/{id}/disable",
			"POST /admin/users/{id}/enable",
			"GET /admin/event-logs",
			"GET /admin/ai-settings",
			"GET /admin/backups",
			"GET /admin/feedback/{id}/screenshot",
			"GET /admin/settings",
			"GET /admin/error-reports",
			"GET /admin/feedback",
			"GET /admin/invite-codes",
			"GET /admin/participants",
			"GET /admin/users",
			"DELETE /admin/users/{id}/avatar",
			"POST /admin/test-email",
			"PUT /admin/users/{id}/ai-access",
			"PUT /admin/users/{id}/email-verified",
			"PUT /admin/feedback/{id}/note",
			"PUT /admin/feedback/{id}/status",
			"POST /admin/backups",
			"GET /admin/stats",
			"PATCH /admin/ai-settings",
			"PATCH /admin/settings",
		],
		ADMIN,
	),
};
