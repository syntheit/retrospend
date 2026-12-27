/**
 * What the body walk has to be told, because no schema says it: bodies for the
 * writes whose right input depends on what is stored, the columns of their own
 * account each write is for, and the writes that turn the caller away, each
 * with why. A write that is in none of these and is not answered fails the
 * walk, and so does an entry that is not needed.
 */
import { randomUUID } from "node:crypto";
import { madeCredential } from "~/test/credentials";
import type { Person } from "./people";
import type { Rules } from "./walk";
import type { SignedIn } from "./writes";

/** `{ name: reason }` for several writes that share one. */
const because = (why: string, ...names: string[]) =>
	Object.fromEntries(names.map((name) => [name, why]));
/** The same body for several writes. */
const body = (make: (p: Person, as: SignedIn) => unknown, ...names: string[]) =>
	Object.fromEntries(names.map((name) => [name, make]));
const twins = (route: string) => [route, `${route}/preview`];

/** Two pixels by two. */
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGMwTpsJRAwQCgAf7gTJ/qZDUgAAAABJRU5ErkJggg==",
	"base64",
);
const picture = () => new File([PNG], "a.png", { type: "image/png" });
const member = (p: Person) => ({
	id: p.ids.own,
	type: "user",
	personId: p.friendId,
});

const RIGHT: Rules["right"] = {
	...body(
		(p) => ({ name: "Ana", username: "ana4711", email: p.facts.email }),
		"user.updateProfile",
	),
	...body(
		(p) => ({ password: p.facts.password }),
		"user.deleteAccount",
		"POST /me/deletion",
	),
	...body(
		(p) => {
			const { text } = madeCredential();
			return {
				currentPassword: p.facts.password,
				newPassword: text,
				confirmPassword: text,
			};
		},
		"profile.changePassword",
		"POST /me/password",
	),
	...body(
		(p) => ({
			currentPassword: p.facts.password,
			newPassword: madeCredential().text,
		}),
		"profile.moveSignIn",
	),
	...body(
		(p) => ({ id: p.facts.spareCategoryId }),
		"DELETE /categories/{id}",
		"POST /categories/{id}/delete/preview",
	),
	...body(
		(p) => ({ id: p.facts.spareCategoryId, targetId: p.ids.own }),
		"categories.remove",
		...twins("POST /categories/{id}/merge"),
	),
	...body(
		(p) => ({ id: p.facts.requestId }),
		"corrections.cancelFix.save",
		"corrections.cancelFix.preview",
		"corrections.withdrawFix.save",
		"corrections.withdrawFix.preview",
	),
	// The web ends the phone's session, and the phone the web's.
	...body((_, as) => ({ id: as.phoneSession }), "deviceSession.disconnect"),
	...body((_, as) => ({ id: as.webSession }), "DELETE /me/sessions/{id}"),
	...body((p) => ({ id: p.ids.own, dueDate: p.facts.due }), "recurring.skip"),
	...body(
		(p) => ({ id: p.ids.own, dueAt: p.facts.due.toISOString() }),
		...twins("POST /recurring/{id}/skip"),
	),
	...body(
		(p) => ({
			projectId: p.ids.own,
			participantType: "shadow",
			participantId: p.ids.own,
		}),
		"project.addParticipant",
	),
	...body(
		(p) => ({ id: p.ids.own, person: { type: "shadow", id: p.ids.own } }),
		"POST /projects/{id}/members",
	),
	...body(
		(p) => ({
			projectId: p.ids.own,
			newOwnerParticipantId: p.friendId,
			confirmProjectName: p.facts.projectName,
		}),
		"project.transferOwnership",
	),
	...body(
		(p) => ({
			id: p.ids.own,
			newOwnerId: p.friendId,
			confirmProjectName: p.facts.projectName,
		}),
		"POST /projects/{id}/ownership",
	),
	...body(
		(p) => ({ projectId: p.ids.own, role: "EDITOR" }),
		"project.resetMagicLink",
	),
	...body(
		(p) => ({ ...member(p), joinedOn: "2026-01-01" }),
		"PUT /projects/{id}/members/{type}/{personId}/dates",
		"POST /projects/{id}/members/{type}/{personId}/dates/preview",
	),
	...body(
		(p) => ({ ...member(p), role: "VIEWER" }),
		"PUT /projects/{id}/members/{type}/{personId}/role",
	),
	...body(member, "DELETE /projects/{id}/members/{type}/{personId}"),
	...body(
		(p) => ({ id: p.ids.own, icon: { kind: "GLYPH", value: "car" } }),
		"wealth.setAssetIcon",
	),
	...body(
		(p) => ({ exchangeRateId: p.facts.rateId }),
		"preferences.toggleFavoriteExchangeRate",
		"POST /settings/favorite-rates",
	),
	...body(
		(p) => ({ expenseId: p.facts.incomeId }),
		"wealth.income.delete.save",
	),
	...body(
		(p) => ({ id: p.facts.incomeId }),
		"DELETE /income/{id}",
		"POST /income/{id}/preview",
	),
	...body(
		() => ({ id: randomUUID(), kind: "WHAT_IF", month: 202611 }),
		"envelope.saveDraft",
		"POST /budget/drafts",
	),
	...body(
		(p) => ({ id: p.ids.own, confirmUnsettled: true }),
		"DELETE /shared-expenses/{id}",
		"entry.shared.delete.save",
	),
	...body(
		(p) => ({
			person: { participantType: "user", participantId: p.friendId },
			direction: "incoming",
			currency: "EUR",
			amount: "1",
		}),
		"settlement.paymentRecord",
	),
	...body(
		(p) => ({
			person: { type: "user", id: p.friendId },
			direction: "incoming",
			currency: "EUR",
			amount: "1",
		}),
		...twins("POST /payments"),
	),
	...body(
		(p) => ({
			id: randomUUID(),
			participant: { type: "user", id: p.friendId },
			currency: "EUR",
			amountMinor: 1,
			envelopeId: p.ids.own,
		}),
		"envelope.forgive",
		"envelope.forgivePreview",
		"corrections.forgive.save",
		"corrections.forgive.preview",
	),
	...body(
		(p) => ({
			id: randomUUID(),
			participant: { type: "user", id: p.friendId },
			currency: "EUR",
			amount: "1",
			envelopeId: p.ids.own,
		}),
		...twins("POST /budget/forgive"),
	),
	...body((p) => ({ jobId: p.ids.own, rows: [] }), "importQueue.commit"),
	...body(
		(p) => ({ id: p.ids.own, rows: [] }),
		...twins("POST /imports/jobs/{id}/finalize"),
	),
	...body((p) => ({ jobId: p.ids.shared }), "importQueue.cancelJob"),
	...body((p) => ({ id: p.ids.shared }), "POST /imports/jobs/{id}/cancel"),
	...body(
		(p) => ({ id: randomUUID(), transactionId: p.ids.shared }),
		"corrections.askToFix.save",
		"corrections.askToFix.preview",
	),
	...body(
		(p) => ({ id: p.ids.shared }),
		...twins("POST /shared-expenses/{id}/fix-requests"),
	),
	...body(
		(p) => ({ id: p.ids.own, file: picture() }),
		"PUT /feedback/{id}/screenshot",
	),
	...body(
		() => ({
			file: new File(["date,title,amount\n2026-10-01,Bread,5"], "a.csv", {
				type: "text/csv",
			}),
			source: "csv",
		}),
		"POST /imports/jobs",
	),
	...body(() => ({ file: picture() }), "PUT /profile/avatar"),
	// better-auth's.
	...body(
		(p) => ({ email: p.facts.email, password: p.facts.password }),
		"POST /sign-in/email",
	),
	...body(
		() => ({
			name: "Nueva",
			username: "nueva4711",
			email: "nueva@pg-test.invalid",
			password: madeCredential().text,
		}),
		"POST /sign-up/email",
	),
	...body(() => ({ name: "script" }), "POST /api-key/create"),
	...body(
		(p) => ({ keyId: p.ids.own, name: "script" }),
		"POST /api-key/update",
	),
	...body(
		() => ({ client_id: "retrospend-cli", scope: "read" }),
		"POST /device/code",
	),
	...body((p) => ({ password: p.facts.password }), "POST /two-factor/enable"),
};

const bothWays = (...names: string[]) =>
	names.flatMap((name) => [name, `${name}Preview`]);
const saved = (...names: string[]) =>
	names.flatMap((name) => [`${name}.save`, `${name}.preview`]);

const REFUSED: Rules["refused"] = {
	...because(
		"needs a link or code from a mail, a form this walk cannot make; sign-in-abuse, reset-tokens, reset-code and recovery.pg.test.ts attack these",
		"auth.verifyEmail",
		"auth.resetPassword",
		"auth.confirmEmailChange",
		"auth.revertEmailChange",
		"guest.resume",
		"POST /auth/recovery/check",
		"POST /auth/recovery/begin",
		"POST /auth/recovery",
		"POST /auth/password-reset/code",
		"notification.unsubscribe",
		"notification.unsubscribeAll",
		"GET /verify-email",
		"GET /reset-password/:token",
		"GET /delete-user/callback",
	),
	...because(
		"a test server sends no mail, and says so before it reads who asks",
		"auth.requestPasswordReset",
		"POST /auth/password-reset",
		"POST /send-verification-email",
	),
	...because(
		"for a guest with a token of their own, not for an account",
		"guest.deleteMyData",
		"claim.linkGuestToGhost",
	),
	...because(
		"the server does not let people make invite codes unless its admin says so",
		"invite.generateUserCode",
		"invite.deleteUserCode",
		"POST /invite-codes",
		"DELETE /invite-codes/{id}",
	),
	...because(
		"tokens are made in the web app: this is a phone's session",
		"POST /tokens",
	),
	...because(
		"the account has no protection keys; the races and the protection tests send these as a phone does",
		"POST /me/protection/enable",
		"POST /me/protection/on",
		"POST /me/protection/off",
		"POST /me/protection/off/rows",
		"POST /me/protection/keys/open",
		"POST /me/protection/password",
		"POST /me/protection/password/begin",
		"POST /me/protection/recovery-key",
		"POST /vault/writes",
	),
	...because(
		"the account signs in with a derived secret already",
		"profile.moveSignIn",
	),
	...because(
		"the book is set up; setting one up twice is refused",
		...bothWays("envelope.setup", "envelope.undoSetup"),
		...twins("POST /budget/setup"),
	),
	...because(
		"this budget is not in the state it undoes or answers: no Limits style, no overspending, no closed month to say yes to, no row up for review, no adjustment, no saved plan",
		...bothWays(
			"envelope.setLimit",
			"envelope.revertLimit",
			"envelope.revertStyle",
			"envelope.carryOverspend",
			"envelope.removeAdjustment",
			"envelope.unapplyDraft",
			"envelope.undoChange",
			"envelope.resolveHidden",
			"envelope.revertHidden",
		),
		"envelope.acknowledgeMonth",
		"envelope.revertPayoffPlan",
		...twins("POST /budget/limits"),
		...twins("POST /budget/limits/revert"),
		...twins("POST /budget/style/revert"),
		...twins("POST /budget/payoff-plan/revert"),
		...twins("POST /budget/carry-overspend"),
		...twins("POST /budget/drafts/{draftId}/unapply"),
		...twins("POST /budget/changes/{id}/undo"),
		...twins("POST /budget/hidden-rows/resolve"),
		...twins("POST /budget/hidden-rows/revert"),
		"POST /budget/months/acknowledge",
		"DELETE /budget/adjustments/{expenseId}",
		"POST /budget/adjustments/{expenseId}/preview",
	),
	...because(
		"takes back something done a moment ago, by its id or its stamp and not by a token",
		...bothWays("envelope.unforgive"),
		...twins("POST /budget/unforgive"),
		...saved(
			"corrections.unforgive",
			"corrections.undoCorrection",
			"corrections.restoreFix",
		),
		"entry.expense.revert.save",
		"entry.shared.revert.save",
		"entry.shared.restore.save",
		"recurring.unconfirm",
		"recurring.unskip",
		"importQueue.undo",
		...twins("POST /imports/jobs/{id}/undo"),
		"project.settleAllUndo",
		"settlement.paymentUnconfirm",
		...saved("verification.restoreAnswer"),
		"wealth.accounts.revertBalanceUpdate.save",
		"wealth.income.undoMoveIn.save",
		"wealth.income.unconfirmRecurring.save",
	),
	...because(
		"needs a settled cost, a closed period or a balance that is not in this ledger",
		...saved("corrections.correct"),
		...twins("POST /shared-expenses/{id}/corrections"),
		"POST /corrections/undo",
		"POST /corrections/undo/preview",
		"billingPeriod.settlePeriod",
		"POST /projects/{id}/billing-periods/{periodId}/settle",
		"project.settleAll",
		"POST /projects/{id}/settle-all/undo",
		"POST /projects/{id}/settle-all/undo/preview",
		"settlement.settleAll",
		...twins("POST /payments/square-up"),
		"wealth.income.confirmRecurring.save",
	),
	...because(
		"every income of this ledger is in the budget already",
		"wealth.income.moveIn.save",
		...twins("POST /income/move-in"),
	),
	...because(
		"better-auth routes it and this server has it off: no social sign-in, no mail of its own, no account deletion or address change of its own, no one-time codes",
		"POST /sign-in/social",
		"POST /link-social",
		"GET /callback/:id",
		"POST /callback/:id",
		"POST /unlink-account",
		"POST /refresh-token",
		"POST /get-access-token",
		"GET /account-info",
		"POST /delete-user",
		"POST /change-email",
		"POST /two-factor/send-otp",
		"POST /two-factor/verify-otp",
		"GET /expo-authorization-proxy",
		"POST /get-session",
	),
	...because(
		"every field a session has is the server's (closed-fields.pg.test.ts)",
		"POST /update-session",
	),
	...because(
		"needs two-factor on, or a code that was asked for; sign-in-abuse.pg.test.ts",
		"POST /two-factor/disable",
		"POST /two-factor/get-totp-uri",
		"POST /two-factor/generate-backup-codes",
		"POST /two-factor/verify-totp",
		"POST /two-factor/verify-backup-code",
		"POST /device/token",
		"POST /device/approve",
		"POST /device/deny",
		"GET /device",
	),
};

const ACCOUNT_WRITES: Rules["accountWrites"] = Object.fromEntries([
	...["auth.recordConsent", "POST /me/consent"].map((name) => [
		name,
		["user.consentIp", "user.consentedAt", "user.consentVersion"],
	]),
	...["user.deleteAccount", "POST /me/deletion"].map((name) => [
		name,
		["user.*", "session.*", "account.*"],
	]),
	// The other sessions end with the old password.
	...["profile.changePassword", "POST /me/password"].map((name) => [
		name,
		["account.password", "session.*"],
	]),
	...["deviceSession.disconnect", "DELETE /me/sessions/{id}"].map((name) => [
		name,
		["session.*"],
	]),
	...[
		"entry.setDefaultRateType",
		"PUT /entry/default-rate-types/{homeCurrency}",
	].map((name) => [name, ["user.defaultRateTypes"]]),
	...["wealth.accounts.setDefault", "PUT /accounts/defaults/{currency}"].map(
		(name) => [name, ["user.defaultAccounts"]],
	),
	[
		"user.updateProfile",
		["user.name", "user.username", "user.lastUsernameChangeAt"],
	],
	["PUT /profile/avatar", ["user.avatarPath"]],
	// Somebody new, who is signed in at once.
	["POST /sign-up/email", ["user.*", "session.*", "account.*"]],
	["POST /sign-in/email", ["session.*"]],
	["POST /sign-out", ["session.*"]],
	[
		"PATCH /settings",
		[
			"autoAcceptSplits",
			"categoryClickBehavior",
			"currencySymbolStyle",
			"defaultCurrency",
			"homeCurrency",
			"monthlyIncome",
			"monthlyIncomeCurrency",
			"numberFormat",
			"smartCurrencyFormatting",
			"timeZone",
		].map((column) => `user.${column}`),
	],
]);

const MAY_NAME: Rules["mayName"] = {
	...because(
		"a cost may be split with any account whose id one knows; it is theirs to turn down",
		"entry.shared.create.save",
		"entry.shared.update.save",
		"sharedTransaction.create",
		"sharedTransaction.update",
		"POST /shared-expenses",
		"PUT /shared-expenses/{id}",
	),
	...because(
		"an account may be added to a project by its id",
		"project.addParticipant",
		"POST /projects/{id}/members",
	),
};

const BY_LINK: Rules["byLink"] = because(
	"the link is the invitation: whoever holds it may come in",
	"guest.register",
	"guest.joinWithAccount",
	"POST /projects/join",
);

const SAY_NOTHING: Rules["sayNothing"] = because(
	"marking a cost as seen answers yes for one the caller is not on, and does nothing; the event stays in their own feed",
	"POST /shared-expenses/{id}/seen",
);

export const RULES: Rules = {
	right: RIGHT,
	refused: REFUSED,
	accountWrites: ACCOUNT_WRITES,
	mayName: MAY_NAME,
	byLink: BY_LINK,
	sayNothing: SAY_NOTHING,
	hints: (caller) => ({
		month: 202610,
		fromMonth: 202610,
		currency: "ARS",
		paymentCurrency: "ARS",
		amount: "0.01",
		principal: "0.01",
		interest: "0.01",
		expectedVersion: 0,
		baseVersion: 0,
		liabilityId: caller.facts.debtId,
		assetAccountId: caller.facts.debtId,
	}),
};
