/**
 * Which envelope columns move an envelope's `version`: the one owner of the
 * list (M7 tranche 2, slice-device-envelope-edits.md, Revisions 2 and 3). The
 * database trigger `envelope_version_moves` bumps the version by 1 when one of
 * ENVELOPE_VERSION_COLUMNS changes value and the writer did not move the
 * version itself. A rename is not in the list: the name is sealed text that
 * encryption-at-rest backfills and key rotations rewrite without changing it,
 * so a rename is versioned by the service (`version = version + 1` in the same
 * statement, for a name that is present in the request), never by the trigger.
 * `src/test/migrations/envelope-version.pg.test.ts` reads the trigger function
 * from the catalog and fails unless it names exactly these columns and every
 * column of the schema is in one list.
 *
 * Category links (envelope_category) are deliberately not versioned: the
 * device does not edit them in this tranche.
 */

/** Device-editable and figure-moving columns the trigger watches: a change to any of them is a new version. */
export const ENVELOPE_VERSION_COLUMNS = [
	"groupId",
	"icon",
	"color",
	"kind",
	"sortOrder",
	"targetAmount",
	"targetMode",
	"targetCadence",
	"targetMonthlyAmount",
	"targetCurrency",
	"targetDueDate",
	"targetRepeat",
	"targetStartMonth",
	"targetTemplateId",
	"targetLiabilityId",
	"leftoverRule",
	"leftoverSweepToId",
	"wealthAccountId",
	"wealthDedicated",
	"archivedAt",
] as const;

export type EnvelopeVersionColumn = (typeof ENVELOPE_VERSION_COLUMNS)[number];

/**
 * Columns the trigger never reads, each with the reason it is safe. A pending
 * device edit must not park because of a write the person did not make.
 */
export const ENVELOPE_VERSION_SKIPPED = {
	id: "the key; it never changes",
	bookId: "the owner book; it never changes",
	version: "the counter itself",
	name: "versioned by the service's SQL increment on a name present in the request, not by the trigger: a reseal (D12 backfill, K9 rotation) rewrites the stored bytes with a fresh nonce without changing the name, and must never park a pending edit",
	limitUndo:
		"server bookkeeping for the one-step limit undo; the device never reads it, and it is cleared as a side effect of target writes that already bump",
	createdAt: "set on create and never edited",
	updatedAt:
		"a stamp the database moves on every write; reading it as a change would bump on every write",
} as const satisfies Record<string, string>;

export type EnvelopeVersionSkipped = keyof typeof ENVELOPE_VERSION_SKIPPED;
