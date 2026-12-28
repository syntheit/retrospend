/**
 * The tables protection does not seal, each with its reason and every column
 * it has. The other half of the inventory (inventory.ts has the sealed half);
 * together they name every table and column of prisma/schema.prisma, so a new
 * one fails `P09` until someone decides what protection does with it.
 *
 * - `KEPT_TABLES` stay readable by the server while protection is on.
 * - `DROPPED_TABLES` lose the account's rows at turn-on and nothing brings the
 *   old ones back.
 */

export interface PlainTable {
	/** The SQL table. */
	readonly table: string;
	readonly why: string;
	readonly columns: readonly string[];
}

const cols = (...lines: string[]): readonly string[] =>
	lines.flatMap((line) => line.split(" "));

export const KEPT_TABLES: Readonly<Record<string, PlainTable>> = {
	User: {
		table: "user",
		why: "Identity and the settings sign-in and shared costs need. The personal columns are in SEALED_COLUMNS",
		columns: cols(
			"id name username email emailVerified image homeCurrency",
			"categoryClickBehavior role isActive createdAt updatedAt",
			"defaultCurrency currencySymbolStyle monthlyIncome",
			"monthlyIncomeCurrency smartCurrencyFormatting",
			"defaultPrivacyMode autoAcceptSplits fiscalMonthStartDay",
			"defaultExpenseDateBehavior defaultAccounts defaultRateTypes",
			"timeZone numberFormat twoFactorEnabled language aiMode",
			"externalAiAllowed aiImportEnabled dataKeySince protectionState",
			"avatarPath lastUsernameChangeAt pendingEmail pendingEmailToken",
			"pendingEmailExpiresAt consentedAt consentVersion consentIp",
		),
	},
	Session: {
		table: "session",
		why: "Sign-in: a session, no ledger data",
		columns: cols(
			"id expiresAt token createdAt updatedAt ipAddress userAgent",
			"userId scopes clientId",
		),
	},
	Account: {
		table: "account",
		why: "Sign-in: credentials",
		columns: cols(
			"id accountId providerId userId accessToken refreshToken",
			"idToken accessTokenExpiresAt refreshTokenExpiresAt scope",
			"password createdAt updatedAt",
		),
	},
	Verification: {
		table: "verification",
		why: "Sign-in: short-lived codes",
		columns: cols("id identifier value expiresAt createdAt updatedAt"),
	},
	VerificationToken: {
		table: "verification_token",
		why: "Sign-in: short-lived codes",
		columns: cols("identifier token expires"),
	},
	PasswordResetToken: {
		table: "password_reset_token",
		why: "Sign-in: reset links, by hash",
		columns: cols("token userId origin expires identifier codeHash"),
	},
	EmailChangeUndo: {
		table: "email_change_undo",
		why: "Sign-in: the address an email change replaced, for 7 days, and its link by hash",
		columns: cols("tokenHash userId previousEmail held createdAt expiresAt"),
	},
	ExchangeRate: {
		table: "exchange_rate",
		why: "Public rates, the same for everyone",
		columns: cols("id date currency type rate createdAt updatedAt"),
	},
	ExchangeRateHistory: {
		table: "exchange_rate_history",
		why: "Public rates, the same for everyone",
		columns: cols("date currency type rate"),
	},
	InviteCode: {
		table: "invite_code",
		why: "Invites to this server",
		columns: cols(
			"id code isActive usedAt expiresAt createdById usedById",
			"createdAt",
		),
	},
	AppSettings: {
		table: "app_settings",
		why: "Server settings",
		columns: cols(
			"id inviteOnlyEnabled createdAt updatedAt",
			"allowAllUsersToGenerateInvites enableEmail defaultAiMode",
			"externalAiAccessMode monthlyAiTokenQuota",
			"monthlyLocalAiTokenQuota monthlyExternalAiTokenQuota",
			"auditPrivacyMode maxConcurrentImportJobs enableFeedback",
			"webhooksAllowPrivateTargets instanceKeySince masterKeyCanary",
			"fieldEncryptionSince sealingFloor",
		),
	},
	SystemStatus: {
		table: "system_status",
		why: "Server jobs: flags and times",
		columns: cols("key value updatedAt"),
	},
	TwoFactor: {
		table: "twoFactor",
		why: "Sign-in: the two-factor secret",
		columns: cols(
			"id secret backupCodes userId verified failedVerificationCount",
			"lockedUntil",
		),
	},
	EventLog: {
		table: "event_log",
		why: "Security log: event types, addresses and ids, no ledger data",
		columns: cols("id timestamp eventType userId ipAddress userAgent metadata"),
	},
	AiUsage: {
		table: "ai_usage",
		why: "Counts of tokens used, no content",
		columns: cols(
			"id userId yearMonth tokensUsed localTokensUsed",
			"externalTokensUsed createdAt updatedAt",
		),
	},
	ShadowProfile: {
		table: "shadow_profile",
		why: "Shared: a person without an account, named in shared costs",
		columns: cols(
			"id createdById name email emailHash phone claimedById",
			"claimedAt createdAt updatedAt",
		),
	},
	GuestSession: {
		table: "guest_session",
		why: "Shared: a guest of a project",
		columns: cols(
			"id name email emailHash magicLinkId projectId sessionToken",
			"createdAt lastActiveAt",
		),
	},
	SharedTransaction: {
		table: "shared_transaction",
		why: "Shared: an expense in a project, or split with other people. One in a project stays even when nobody else is in the project. The own category is in SEALED_COLUMNS",
		columns: cols(
			"id description amount currency date categoryId splitMode",
			"exchangeRate notes receiptUrl isLocked lockedByPaymentId",
			"correctsId paidByType paidById createdByType createdById",
			"projectId billingPeriodId createdAt updatedAt",
		),
	},
	SplitParticipant: {
		table: "split_participant",
		why: "Shared: who owes what on a split. The own category is in SEALED_COLUMNS",
		columns: cols(
			"id transactionId participantType participantId shareAmount",
			"sharePercentage shareUnits verificationStatus verifiedAt",
			"rejectionReason hasUnseenChanges categoryId categorySource",
			"createdAt updatedAt",
		),
	},
	Settlement: {
		table: "settlement",
		why: "Shared: what a payment settled. The envelope of a forgiven balance is in SEALED_COLUMNS",
		columns: cols(
			"id fromParticipantType fromParticipantId toParticipantType",
			"toParticipantId amount currency convertedAmount",
			"convertedCurrency exchangeRateUsed paymentMethod",
			"billingPeriodId status confirmedByPayer confirmedByPayee note",
			"initiatedAt settledAt rejectedAt rejectedReason reminderSentAt",
			"reminderCount autoConfirmedReason projectId paymentGroupId",
			"isOffset kind rateType forgiveEnvelopeId",
		),
	},
	Payment: {
		table: "payment",
		why: "Shared: a payment between two people",
		columns: cols(
			"id payerType payerId payeeType payeeId amount currency",
			"rateType rate rateCurrency paymentMethod paidOn note",
			"recordedByType recordedById status createdAt updatedAt",
		),
	},
	FixRequest: {
		table: "fix_request",
		why: "Shared: a question about a split",
		columns: cols(
			"id transactionId requestedByType requestedById askedType",
			"askedId message reply status createdAt updatedAt answeredAt",
			"fixedById",
		),
	},
	AuditLogEntry: {
		table: "audit_log_entry",
		why: "Shared: the history of shared costs, which everyone on them reads. Turning on takes the ids of the person's own categories and envelopes out of `changes` (services/protection/audit-ids.ts), for good: history then shows no category",
		columns: cols(
			"id timestamp actorType actorId action targetType targetId",
			"changes context projectId",
		),
	},
	Project: {
		table: "project",
		why: "Shared: a project and its members' costs",
		columns: cols(
			"id name description budgetAmount budgetCurrency",
			"primaryCurrency createdById visibility status",
			"billingCycleLength billingCycleDays billingAutoClose",
			"billingCloseReminderDays billingClosePermission",
			"autoAcceptSplits createdAt updatedAt imagePath",
		),
	},
	ProjectParticipant: {
		table: "project_participant",
		why: "Shared: who is in a project. How it counts in the own budget and reports is in SEALED_COLUMNS",
		columns: cols(
			"id projectId participantType participantId role joinedAt",
			"joinedOn leftOn excludeFromAnalytics budgetRouting",
			"budgetEnvelopeId",
		),
	},
	BillingPeriod: {
		table: "billing_period",
		why: "Shared: a project's billing period",
		columns: cols(
			"id projectId label startDate endDate status closedById",
			"closedAt settledAt createdAt",
		),
	},
	PaymentMethod: {
		table: "payment_method",
		why: "Shared: shown to the people who pay the person back",
		columns: cols(
			"id userId type label identifier rank visibility minAmount",
			"currency network createdAt updatedAt",
		),
	},
	MagicLink: {
		table: "magic_link",
		why: "Shared: a project's invite link",
		columns: cols(
			"id projectId roleGranted createdById expiresAt maxUses",
			"useCount isActive createdAt",
		),
	},
	Notification: {
		table: "notification",
		why: "In-app notices about shared costs (createNotification callers); an old one that names a recurring expense is deleted at the turn-on",
		columns: cols("id userId type title body data isRead createdAt"),
	},
	NotificationPreference: {
		table: "notification_preference",
		why: "Which notices go where",
		columns: cols("id userId type inApp push email digestMode"),
	},
	UsernameHistory: {
		table: "username_history",
		why: "Identity: old usernames, so nobody can take one over",
		columns: cols("id userId previousUsername changedAt"),
	},
	Feedback: {
		table: "feedback",
		why: "A message the person chose to send to the admin",
		columns: cols(
			"id userId message pageUrl userAgent viewportSize appVersion",
			"category screenshotPath diagnostics status adminNote createdAt",
			"updatedAt",
		),
	},
	AdminAccessLog: {
		table: "admin_access_log",
		why: "Security log: which admin acted on the account",
		columns: cols("id userId adminId action createdAt"),
	},
	ErrorReport: {
		table: "error_report",
		why: "A crash report the person chose to send to the admin, scrubbed by the app",
		columns: cols(
			"id userId kind message stack screen appVersion build os device",
			"occurredAt createdAt",
		),
	},
	Apikey: {
		table: "apikey",
		why: "Sign-in: access tokens, by hash. The guard refuses them on every personal route",
		columns: cols(
			"id configId name start referenceId prefix key refillInterval",
			"refillAmount lastRefillAt enabled rateLimitEnabled",
			"rateLimitTimeWindow rateLimitMax requestCount remaining",
			"lastRequest expiresAt createdAt updatedAt permissions metadata",
		),
	},
	DeviceCode: {
		table: "device_code",
		why: "Sign-in: device approval codes",
		columns: cols(
			"id deviceCode userCode userId expiresAt status lastPolledAt",
			"pollingInterval clientId scope",
		),
	},
	ApiRateLimit: {
		table: "api_rate_limit",
		why: "Request counters by key",
		columns: cols("key windowStart count"),
	},
	PushDevice: {
		table: "push_device",
		why: "Where to send a push: a token and a device name",
		columns: cols(
			"id userId platform transport token endpoint p256dh auth",
			"addressHash apnsSandbox appVersion deviceName sessionId",
			"apiKeyId lastSeenAt createdAt updatedAt",
		),
	},
	Webhook: {
		table: "webhook",
		why: "The person's own endpoints. Protected accounts send shared events only",
		columns: cols(
			"id userId name url eventTypes secretCipher secretStart",
			"previousSecretCipher previousSecretExpiresAt enabled",
			"consecutiveFailures disabledAt disabledReason createdAt",
			"updatedAt",
		),
	},
	SyncChange: {
		table: "sync_change",
		why: "Which row changed when: ids only. Kept so a device with an old cursor hears of every row a turn-off did not bring back",
		columns: cols("entity entityId userId op txid seq changedAt"),
	},
	VaultRecord: {
		table: "vault_record",
		why: "The sealed records themselves",
		columns: cols(
			"userId id collectionId entity version ciphertext deletedAt",
			"txid seq createdAt updatedAt",
		),
	},
	SyncState: {
		table: "sync_state",
		why: "Server state of the sync feeds",
		columns: cols("id epoch floorTxid stateOid databaseOid"),
	},
	ProtectionKeySet: {
		table: "protection_key_set",
		why: "The account's own key parameters and public key",
		columns: cols(
			"userId kdfSalt kdfMemoryKiB kdfPasses publicKey recoveryHash",
			"version createdAt updatedAt",
		),
	},
	PendingFile: {
		table: "pending_file",
		why: "Paths of files that must be deleted, gone with the file. Server-made names, no owner",
		columns: cols("id store path dueAt"),
	},
	PendingStatistics: {
		table: "pending_statistics",
		why: "A turn-on after which the planner's statistics are still to be made again, whose it was is not said. Gone once they are",
		columns: cols("id createdAt"),
	},
	ProtectionReceipt: {
		table: "protection_receipt",
		why: "One a turn-off: a number, a random-looking tag and 1,064 sealed bytes, the proof and the word for the person's own other phones that their rows really came back. It says nothing about the rows, and is kept as long as the account",
		columns: cols("id userId head tag knows createdAt"),
	},
	ProtectionSharedLink: {
		table: "protection_shared_link",
		why: "Which shared rows had a category or envelope of the person's own when protection turned on: ids, never which one. Turning off needs it to give back a link no route would allow today, and deletes it",
		columns: cols("userId entity rowId"),
	},
	ProtectionKeyWrap: {
		table: "protection_key_wrap",
		why: "Wrapped keys, which only the person's password or recovery key opens",
		columns: cols("id userId role targetId wrapped createdAt"),
	},
};

/**
 * Tables that exist in the database only, made in raw SQL and unknown to
 * Prisma, by SQL name. `inventory-catalog.pg.test.ts` walks the live catalog,
 * so one made later has to be placed here.
 */
export const RAW_TABLES: Readonly<Record<string, Omit<PlainTable, "table">>> = {
	_prisma_migrations: {
		why: "Which migrations ran",
		columns: cols(
			"id checksum finished_at migration_name logs rolled_back_at",
			"started_at applied_steps_count",
		),
	},
	split_participant_removal: {
		why: "Shared: what a person who took themselves off a split may put back. A share amount and status, no category",
		columns: cols(
			"splitId transactionId userId shareAmount sharePercentage",
			"shareUnits verificationStatus removedAt",
		),
	},
	payment_tx_note: {
		why: "Shared: what a payment row was before the running transaction, for the database's own checks. The next payment write deletes it",
		columns: cols("txid kind key data"),
	},
	"keystore.user_data_key": {
		why: "The server's own data keys for text at rest, wrapped",
		columns: cols("userId keyId wrappedKey masterKeyId createdAt"),
	},
	"keystore.instance_text_key": {
		why: "The server's own key for shared text at rest, wrapped",
		columns: cols("keyId wrappedKey masterKeyId createdAt"),
	},
};

export interface DroppedTable extends PlainTable {
	/** `rebuilt`: made again after a turn-off. `dropped`: gone for good. */
	readonly as: "rebuilt" | "dropped";
}

export const DROPPED_TABLES: Readonly<Record<string, DroppedTable>> = {
	BudgetDirty: {
		table: "budget_dirty",
		as: "rebuilt",
		why: "Marks that budget months need computing again, written by triggers. A restore leaves one mark from the book's start, and a device treats a book it just pulled the same way",
		columns: cols("id bookId fromMonth createdAt"),
	},
	ImportJob: {
		table: "import_job",
		as: "dropped",
		why: "An uploaded bank file and the rows read from it. The expenses it made are sealed",
		columns: cols(
			"id userId status type fileName fileSize fileType fileData",
			"transactions warnings errorMessage totalTransactions",
			"importedCount skippedDuplicates createdAt processingAt",
			"readyForReviewAt reviewingAt completedAt failedAt",
			"progressPercent statusMessage",
		),
	},
	IdempotencyKey: {
		table: "idempotency_key",
		as: "dropped",
		why: "Stored answers and undo copies hold amounts and titles. The key of the request that turns protection on is kept, so its retry gets its answer",
		columns: cols(
			"id userId key requestHash completedAt status responseBody",
			"createdAt expiresAt",
		),
	},
	UndoStashCategory: {
		table: "undo_stash_category",
		as: "dropped",
		why: "The category a deleted or edited shared expense had, for its undo, whoever may undo it. A turn-on deletes every row that names a category of the person's, also one that is gone since; else it goes with the stored copy it belongs to",
		columns: cols(
			"stashId rowId userId categoryId categoryOwnerId categorySource",
		),
	},
	ExportJob: {
		table: "export_job",
		as: "dropped",
		why: "An export request; its file holds the whole ledger and is deleted too",
		columns: cols(
			"id userId kind params timeZone status fileName contentType",
			"sizeBytes storagePath error createdAt startedAt completedAt",
			"expiresAt",
		),
	},
	ApiEvent: {
		table: "api_event",
		as: "dropped",
		why: "Events about personal rows, with ids and amounts. The types a protected account may read stay (PROTECTED_FEED_TYPES), as do bare copies of other people's shared writes",
		columns: cols(
			"id seq txid userId actorUserId type entityType entityId",
			"payload createdAt fannedOutAt pushedAt sourceEventId",
		),
	},
	WebhookDelivery: {
		table: "webhook_delivery",
		as: "dropped",
		why: "Deliveries that were queued or made about those events",
		columns: cols(
			"id webhookId userId eventId eventType status attempts",
			"nextAttemptAt lastAttemptAt lastStatusCode lastError",
			"deliveredAt createdAt",
		),
	},
	PushDelivery: {
		table: "push_delivery",
		as: "dropped",
		why: "Pushes that were queued or sent, with ids and amounts",
		columns: cols(
			"id userId deviceId eventId eventType channel dedupeKey payload",
			"status attempts nextAttemptAt lastAttemptAt lastStatusCode",
			"lastError sentAt createdAt",
		),
	},
	ProtectionRestoreRow: {
		table: "protection_restore_row",
		as: "dropped",
		why: "Rows on their way back while protection is turned off: gone at the commit, at an abort or after a day",
		columns: cols("id userId recordKey rowText expiresAt"),
	},
};
