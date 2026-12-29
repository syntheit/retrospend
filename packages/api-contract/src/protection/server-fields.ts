/**
 * Every field a protected account's phone may send, by the route that takes
 * it: a reviewed list for the tests, held equal to the contract
 * (server-fields.test.ts). The guard in outgoing.ts knows a sealed field by
 * its column's name, so a contract field that carries the same thing under a
 * new name would pass it. A new field therefore fails until somebody has asked
 * whether it says anything of the person's own rows, and listed it here.
 *
 * `!` marks the ones that do. They never leave: the router keeps them, or, for
 * the rows, sends them only while the person turns protection off.
 */
const SPLIT =
	"amount !categoryId currency date description id notes paidBy.id paidBy.type projectId splitMode splitWith[].id splitWith[].shareAmount splitWith[].sharePercentage splitWith[].shareUnits splitWith[].type";
/** An edit also names when the shared row was last changed, which the server wrote itself. */
const SPLIT_EDIT = `${SPLIT} expectedUpdatedAt`;
const FORGIVE =
	"amount currency !envelopeId id participant.id participant.type";
const PAYMENT =
	"allowOverpay amount applyTo[].currency applyTo[].scope currency customRate customRate.currency customRate.rate differentPayment direction everything id matchClaimId note paidOn paymentMethod person.id person.type rateType";
const CONFIRM = "amount id paidOn paymentMethod";
const PROJECT =
	"billingAutoClose billingClosePermission billingCloseReminderDays billingCycleDays billingCycleLength budgetAmount budgetCurrency description id name primaryCurrency visibility";
const MEMBER_DATES = "id joinedOn leftOn personId type";
const SETTLE_ALL = "expect[].currency expect[].minor expect[].person id";
const PAGE = "cursor limit";
const KDF = "kdf.memoryKiB kdf.passes kdf.salt";
/** An error report: scrubbed of addresses, emails, tokens and amounts before it is kept (apps/mobile, features/feedback). */
const reportIn = (list: string) =>
	["appVersion", "build", "device", "kind", "message", "occurredAt", "os"]
		.concat("screen", "stack")
		.map((name) => `${list}[].${name}`)
		.join(" ");

export const SERVER_FIELDS: Readonly<Record<string, string>> = {
	"account.changePassword": "currentPassword newPassword",
	"account.delete": "password",
	"account.deletionPreview": "",
	"account.endSession": "id",
	"account.recordConsent": "consentVersion",
	"account.sessions": "",

	"admin.aiUsage": "yearMonth",
	"admin.createInviteCode": "",
	"admin.deleteErrorReport": "id",
	"admin.deleteFeedback": "id",
	"admin.deleteGuestSession": "id",
	"admin.deleteInviteCode": "id",
	"admin.deleteShadowProfile": "id",
	"admin.deleteUser": "id",
	"admin.disableUser": "id",
	"admin.enableUser": "id",
	"admin.eventLogs": `${PAGE} eventType`,
	"admin.getAiSettings": "",
	"admin.getBackups": "",
	"admin.getFeedbackScreenshot": "id",
	"admin.getSettings": "",
	"admin.listErrorReports": PAGE,
	"admin.listFeedback": `${PAGE} status`,
	"admin.listInviteCodes": `${PAGE} status`,
	"admin.listParticipants": "",
	"admin.listUsers": PAGE,
	"admin.removeAvatar": "id",
	"admin.sendTestEmail": "",
	"admin.setAiAccess": "allowed id",
	"admin.setEmailVerified": "id verified",
	"admin.setFeedbackNote": "id note",
	"admin.setFeedbackStatus": "id status",
	"admin.startBackup": "",
	"admin.stats": "",
	"admin.updateAiSettings":
		"defaultAiMode externalAiAccessMode monthlyAiTokenQuota monthlyExternalAiTokenQuota monthlyLocalAiTokenQuota",
	"admin.updateSettings":
		"allowAllUsersToGenerateInvites auditPrivacyMode enableEmail enableFeedback inviteOnlyEnabled maxConcurrentImportJobs webhooksAllowPrivateTargets",

	"auth.beginRecovery": "recoveryAuthKey token",
	"auth.checkRecovery": "token",
	"auth.prelogin": "email",
	"auth.recover": `baseVersion ${KDF} newAuthKey recoveryAuthKey token wrappedAccountKey`,
	"auth.redeemResetCode": "code email",
	"auth.requestResetCode": "email",

	"budget.forgive": FORGIVE,
	"budget.previewForgive": FORGIVE,
	"budget.unforgive": "paymentId",
	// Only a token the server signed, for a balance let go.
	"budget.previewUndo": "token",
	"budget.undo": "token",

	"corrections.askToFix": "id message requestId",
	"corrections.previewAskToFix": "id message requestId",
	"corrections.undo": "token",

	"currencies.bestRate": "currency date type",
	"currencies.dailyRates": "",
	"currencies.historyRates": `${PAGE} from to`,
	"currencies.list": `${PAGE} kind`,
	"currencies.listRates": `${PAGE} currency date type`,
	"currencies.rateHistory": `${PAGE} currency from to type`,
	"currencies.sync": "",
	"currencies.syncStatus": "",
	"entry.setDefaultRateType": "homeCurrency rateType",
	"events.list": "after limit",

	"feedback.attachScreenshot": "file id",
	"feedback.submit": `appVersion category diagnostics.appVersion diagnostics.build diagnostics.device diagnostics.locale diagnostics.os diagnostics.protection.code diagnostics.protection.flow diagnostics.protection.names[] diagnostics.protection.occurredAt ${reportIn("diagnostics.recentErrors")} diagnostics.serverVersion message pageUrl userAgent viewportSize`,
	"feedback.submitErrorReports": reportIn("reports"),
	"invite-codes.create": "",
	"invite-codes.delete": "id",
	"invite-codes.list": `${PAGE} status`,

	"notifications.getPreferences": "",
	"notifications.list": `${PAGE} unreadOnly`,
	"notifications.markAllRead": "",
	"notifications.markRead": "id",
	"notifications.unreadCount": "",
	"notifications.updatePreferences":
		"preferences[].digestMode preferences[].email preferences[].inApp preferences[].push preferences[].type",

	"payment-methods.list": "",
	"payment-methods.match": "id type",
	"payment-methods.replace":
		"methods[].currency methods[].id methods[].identifier methods[].label methods[].minAmount methods[].network methods[].type methods[].visibility",
	"payments.confirm": CONFIRM,
	"payments.previewConfirm": CONFIRM,
	"payments.previewRecord": PAYMENT,
	"payments.record": PAYMENT,
	"payments.undo": "token",
	"people.create": "email id name",
	"people.get": "id type",
	"people.ledger": `${PAGE} id projectId type`,
	"people.list": "",
	"people.remind": "id type",
	"people.settle": "currency direction id rateType scope type",

	"platform.me": "",
	"platform.serverInfo": "",
	"profile.cancelEmailChange": "",
	"profile.get": "",
	"profile.getBackground": "",
	"profile.removeAvatar": "",
	"profile.setAvatar": "file",
	"profile.setBackground": "animation color density opacity symbolSets[]",
	"profile.update": "currentPassword email name username",

	"projects.addMember": "id joinedOn person.id person.type role",
	"projects.create": PROJECT,
	"projects.createMagicLink": "expiresAt id maxUses roleGranted",
	"projects.delete": "id",
	"projects.get": "id",
	"projects.joinWithInvite": "linkId",
	"projects.list": "",
	"projects.magicLinks": "id",
	"projects.members": "date id",
	"projects.previewDelete": "id",
	"projects.previewSetMemberDates": MEMBER_DATES,
	"projects.previewSettleAll": SETTLE_ALL,
	"projects.removeMember": "id personId type",
	"projects.resetMagicLink": "id role",
	"projects.revokeMagicLink": "id linkId",
	"projects.setMemberDates": MEMBER_DATES,
	"projects.settleAll": SETTLE_ALL,
	"projects.settleAllPlan": "id",
	"projects.summary": "id periodId",
	"projects.undoSettleAll": "id token",
	"projects.update": `${PROJECT} autoAcceptSplits status`,

	"protection.beginPasswordRotation": "currentAuthKey",
	"protection.dropStagedRows": "",
	"protection.enable": `authKey currentPassword ${KDF} publicKey recoveryAuthKey replace totpCode wraps[].id wraps[].role wraps[].targetId wraps[].wrapped`,
	"protection.keys": "",
	"protection.newRecoveryKey":
		"baseVersion currentAuthKey recoveryAuthKey wrappedRecoveryKey",
	"protection.openKeys": "authKey",
	"protection.rotatePassword": `baseVersion currentAuthKey ${KDF} newAuthKey wrappedAccountKey`,
	"protection.stageRows": "!rows[].row.* rows[].table",
	"protection.state": "",
	"protection.turnOff":
		"authKey digest head.id head.seal head.version nothingToRestore receipt.head receipt.knows receipt.tag",
	"protection.turnOn": "authKey digest format head.id head.seal head.version",
	"push.list": PAGE,
	"push.register":
		"apnsSandbox appVersion deviceName endpoint keys.auth keys.p256dh platform token transport",
	"push.remove": "id",

	"settings.update":
		"aiImportEnabled aiMode autoAcceptSplits categoryClickBehavior currencySymbolStyle defaultCurrency defaultExpenseDateBehavior defaultPrivacyMode fiscalMonthStartDay homeCurrency language !monthlyIncome !monthlyIncome.currency !monthlyIncome.minor numberFormat smartCurrencyFormatting timeZone",

	"shared-expenses.accept": "id",
	"shared-expenses.create": SPLIT,
	"shared-expenses.delete": "confirmUnsettled id settled",
	"shared-expenses.get": "id",
	"shared-expenses.previewAccept": "id",
	"shared-expenses.previewCreate": SPLIT,
	"shared-expenses.previewDelete": "confirmUnsettled id settled",
	"shared-expenses.previewReject": "id reason",
	"shared-expenses.previewUpdate": SPLIT_EDIT,
	"shared-expenses.reject": "id reason",
	"shared-expenses.undo": "token",
	"shared-expenses.update": SPLIT_EDIT,
	"sync.sharedRows": "",

	"tokens.create": "expiresInDays name scopes[]",
	"tokens.list": PAGE,
	"tokens.revoke": "id",
	"vault.changes": PAGE,
	"vault.empty": "",
	// The ciphertext, and ids that say nothing of what they name.
	"vault.writes":
		"writes[].baseVersion writes[].ciphertext writes[].collectionId writes[].entity writes[].id",
};

const listed = (route: string) =>
	(SERVER_FIELDS[route] ?? "").split(" ").filter(Boolean);

/** Every field of a route's input, sorted. */
export const fieldsOf = (route: string): string[] =>
	listed(route)
		.map((path) => path.replace(/^!/, ""))
		.sort();
/** The ones that never leave the phone. */
export const ownFieldsOf = (route: string): string[] =>
	listed(route).flatMap((path) =>
		path.startsWith("!") ? [path.slice(1)] : [],
	);
