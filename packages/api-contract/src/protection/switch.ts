import * as z from "zod";
import type { ProtectionSwitchReason } from "../common/errors";
import { v1 } from "../common/meta";
import { timestampSchema } from "../core";
import { KEY_TEXT } from "../keys";

const TAG = ["Advanced protection"];

/** Most rows one export page carries, and the page size when none is asked for. */
export const PROTECTION_MAX_ROWS = 1000;
export const PROTECTION_DEFAULT_ROWS = 500;

/**
 * One row as it is sealed: the model it belongs to and its columns in wire
 * form. The columns are the inventory's (protection/inventory.ts), not this
 * schema's, so the document stays small and a new column needs no new version;
 * the server checks every row against the inventory.
 */
export const protectionRowSchema = z
	.object({
		table: z.string().min(1).max(64).meta({
			description: "The name of the table, as the protection inventory has it.",
		}),
		row: z.record(z.string(), z.unknown()).meta({
			description:
				"Every column of the row: decimals and big integers as text, times as ISO instants in UTC.",
		}),
	})
	.meta({ id: "ProtectionRow" });

export const protectionRowsQuerySchema = z.object({
	cursor: z.string().min(1).max(1024).optional().meta({
		description: "The cursor of the last page. Omit it for the first page.",
	}),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(PROTECTION_MAX_ROWS)
		.default(PROTECTION_DEFAULT_ROWS),
});

export const protectionRowsSchema = z
	.object({
		rows: z.array(protectionRowSchema),
		nextCursor: z.string().nullable(),
	})
	.meta({ id: "ProtectionRows" });

/** 24 bytes as base64url: every text of this length is one. */
const SEAL_TEXT = /^[A-Za-z0-9_-]{32}$/;

/**
 * The vault's head: the one record every upload moves, so its version says
 * whether another device wrote since this one looked. A vault that was emptied,
 * or restored from a backup, counts from an old number again; the nonce its head
 * was sealed with never comes again, so `seal` says which vault it is.
 */
export const vaultHeadSchema = z
	.object({
		id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
		version: z.int().min(1),
		seal: z.string().regex(SEAL_TEXT).meta({
			description:
				"The nonce the record is sealed with, as the server gave it: bytes 18 to 41 of its ciphertext, base64url, 32 characters.",
		}),
	})
	.meta({ id: "VaultHead" });

const digestSchema = z.string().regex(KEY_TEXT);

const authKeySchema = z.string().regex(KEY_TEXT).meta({
	description:
		"The sign-in secret you derived from your current password, base64url, 43 characters. Counted as a try, like a password change, and given back when it is right.",
});

/**
 * The form of the records a device seals: RECORD_SCHEMA_VERSION of the crypto
 * package, which this one cannot depend on (crypto-rules.test.ts holds the two
 * together). No account has records of an earlier form, and one that an older app
 * filled could be read by nobody.
 */
export const RECORD_FORMAT = 2;

export const turnProtectionOnSchema = z
	.object({
		authKey: authKeySchema,
		format: z.literal(RECORD_FORMAT).meta({
			description:
				"The form your app sealed the records in: the schema version that is sealed with each. An app that seals an older form can't turn protection on.",
		}),
		head: vaultHeadSchema.meta({
			description:
				"The vault's head record: the version you last wrote, and its nonce as you read it back.",
		}),
		digest: digestSchema.meta({
			description:
				"The digest over every row you sealed, 43 characters of base64url: BLAKE2b-256 over the sorted prints of the rows.",
		}),
	})
	.meta({ id: "TurnProtectionOn" });

export const turnProtectionOnResultSchema = z
	.object({
		state: z.literal("ON"),
		signedOut: z.int().min(0).meta({
			description: "How many other sessions the change signed out.",
		}),
	})
	.meta({ id: "TurnProtectionOnResult" });

/** Most receipts an account keeps: one a turn-off, none ever removed. */
export const PROTECTION_MAX_RECEIPTS = 50;

/** 32 bytes as base64url, in the one form that decodes and encodes to itself. */
const TAG_TEXT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** 1,064 bytes as base64url, in that one form too. */
const KNOWS_TEXT = /^[A-Za-z0-9_-]{1418}[AEIMQUYcgkosw048]$/;

/**
 * What a turn-off leaves for the person's other phones. The server compares
 * `head` with the one the commit names and stores the rest as it is: it cannot
 * check it, and it does not say so.
 */
export const protectionReceiptSchema = z
	.object({
		head: z.int().min(1).meta({
			description:
				"The version of the vault's head record the rows came from. The same as `head.version` of the commit.",
		}),
		tag: z.string().regex(TAG_TEXT).meta({
			description:
				"32 bytes your device made with the secret of the protection period that ends, base64url, 43 characters. The server stores them and cannot check them.",
		}),
		knows: z.string().regex(KNOWS_TEXT).meta({
			description:
				"1,064 bytes your device sealed for your other devices, base64url without padding, exactly 1,419 characters. The server stores them, returns them unchanged and cannot read them.",
		}),
	})
	.meta({ id: "ProtectionReceipt" });

/** What a person can be told before anything changes: turning on refuses each of them, with the same `reason`. */
export const PROTECTION_BLOCKERS = [
	"shared_budget",
	"import_waiting",
	"receipts_full",
] as const satisfies readonly ProtectionSwitchReason[];
export type ProtectionBlocker = (typeof PROTECTION_BLOCKERS)[number];

export const protectionStateSchema = z
	.object({
		state: z.enum(["ON", "OFF"]).meta({
			description:
				"What the server says. A device that saw this account protected believes OFF only with a receipt whose tag it can check for the period it knows.",
		}),
		receipts: z
			.array(protectionReceiptSchema.extend({ createdAt: timestampSchema }))
			.max(PROTECTION_MAX_RECEIPTS)
			.meta({
				description:
					"One for each time protection was turned off, newest first, all of them, also while it is on.",
			}),
		blockedBy: z.array(z.enum(PROTECTION_BLOCKERS)).optional().meta({
			description:
				"While protection is off: what turning it on would be refused for now, by the `reason` of that refusal. Empty when nothing is in the way. Ask before you change the password. Absent while protection is on, and from a server before 0.5.",
		}),
	})
	.meta({ id: "ProtectionState" });

/** Most rows one upload carries. */
export const PROTECTION_MAX_STAGED_ROWS = 500;

export const stageProtectionRowsSchema = z
	.object({
		rows: z.array(protectionRowSchema).min(1).max(PROTECTION_MAX_STAGED_ROWS),
	})
	.meta({ id: "StageProtectionRows" });

export const stageProtectionRowsResultSchema = z
	.object({
		staged: z.int().min(0).meta({
			description: "How many rows wait for the commit now, over all uploads.",
		}),
		expiresAt: timestampSchema.meta({
			description: "When the rows of this upload are removed.",
		}),
	})
	.meta({ id: "StageProtectionRowsResult" });

export const dropStagedRowsResultSchema = z
	.object({ removed: z.int().min(0) })
	.meta({ id: "DropStagedRowsResult" });

export const turnProtectionOffSchema = z
	.object({
		authKey: authKeySchema,
		head: vaultHeadSchema.meta({
			description:
				"The vault's head record: the version you last pulled, and its nonce.",
		}),
		digest: digestSchema.meta({
			description:
				"The digest over every row you uploaded, computed as for turning on.",
		}),
		receipt: protectionReceiptSchema.meta({
			description:
				"The proof for your other devices, stored with the change of state and returned by GET /me/protection as long as the account exists. `head` must equal `head.version` above (400, `reason` receipt_mismatch).",
		}),
		nothingToRestore: z.literal(true).optional().meta({
			description:
				"Send true when the account really has no rows but its settings row. Without it, a vault that holds records is not deleted for a phone that sent nothing back.",
		}),
	})
	.meta({ id: "TurnProtectionOff" });

export const turnProtectionOffResultSchema = z
	.object({
		state: z.literal("OFF"),
		signedOut: z.int().min(0).meta({
			description: "How many other sessions the change signed out.",
		}),
	})
	.meta({ id: "TurnProtectionOffResult" });

export type StageProtectionRows = z.infer<typeof stageProtectionRowsSchema>;
export type ProtectionReceipt = z.infer<typeof protectionReceiptSchema>;
export type ProtectionStateDto = z.infer<typeof protectionStateSchema>;
export type TurnProtectionOff = z.infer<typeof turnProtectionOffSchema>;
export type VaultHead = z.infer<typeof vaultHeadSchema>;
export type TurnProtectionOn = z.infer<typeof turnProtectionOnSchema>;
export type ProtectionRowsQuery = z.infer<typeof protectionRowsQuerySchema>;
export type ProtectionRowsDto = z.infer<typeof protectionRowsSchema>;

/**
 * Turning Advanced protection on and off (e2ee-plan-2026-12-24 part 6). Only the
 * phone app's session may (scope `vault`): no web session, token, API key or
 * device session.
 */
export const protectionSwitchContract = {
	state: v1
		.route({
			method: "GET",
			path: "/me/protection",
			operationId: "getProtectionState",
			tags: TAG,
			summary: "Whether protection is on, and the receipts of every turn-off",
			description:
				"The state and every receipt a device left when it turned protection off, newest first, in either state. A device that saw the account protected checks the receipt of that period before it believes OFF: a restored backup or a dishonest server has none. Works when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault" })
		.output(protectionStateSchema),
	exportRows: v1
		.route({
			method: "GET",
			path: "/me/protection/rows",
			operationId: "exportProtectionRows",
			tags: TAG,
			summary: "Every row that turning protection on would seal",
			description:
				"Your own rows of every table the protection inventory seals, whole, your own links from shared costs to your categories and envelopes, and the bytes of the pictures you uploaded for your accounts (`AccountPicture`). The server deletes those files when protection turns on, so seal them like any row: the digest covers them. An account with a picture has no path in its row. Page until `nextCursor` is null. A row written while you page may be missing; turning on compares a digest and refuses. 409 conflict (`reason` import_waiting) on the first page while an import of yours is queued, being read or waits for review: finish or discard it first. Answers protected_account once protection is on, and 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault" })
		.input(protectionRowsQuerySchema)
		.output(protectionRowsSchema),
	turnOn: v1
		.route({
			method: "POST",
			path: "/me/protection/on",
			operationId: "turnProtectionOn",
			tags: TAG,
			summary: "Turn Advanced protection on",
			description:
				"Send it once every row of GET /me/protection/rows is sealed, uploaded and read back. In one step it checks that the vault's head and the digest of your rows are still what you sealed, deletes the plain rows, uploaded account pictures, imports, exports, stored answers, events and queued deliveries, signs out every other session and turns protection on. Shared costs, and every expense in a project even when nobody else is in it, stay readable by the server, without your own categories and envelopes. Needs the current sign-in secret (5 tries per session and 20 per account in 15 minutes, shared with every password check, then 429; a right one gives its try back; a wrong one is 400 wrong_password; 404 when you have no keys). 409 protection_rows_changed when anything changed since you sealed: nothing was deleted, read the rows again. 409 recovery_unavailable without a recovery key, 409 conflict when protection is on already (`reason` wrong_state) or you are in a budget with someone else (`reason` shared_budget) or an import of yours is queued, being read or waits for review (`reason` import_waiting: finished, failed and discarded ones are deleted, this one is not) or protection was turned off 50 times already (`reason` receipts_full), 400 (`reason` rows_invalid) when a row of yours names another person's row, so it could not come back later: `rows` says which, 20 at most. The same 400 without `rows` when another person's row names one of yours, which deleting yours would take from them. These refusals carry a `reason`. At most 20 turn-ons and turn-offs with a right secret in 15 minutes, then 429. 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_on" })
		.input(turnProtectionOnSchema)
		.output(turnProtectionOnResultSchema),
	stageRows: v1
		.route({
			method: "POST",
			path: "/me/protection/off/rows",
			operationId: "stageProtectionRows",
			tags: TAG,
			summary: "Send back rows before turning protection off",
			description:
				"1 to 500 opened rows, in the form GET /me/protection/rows gave them, pictures included, each of at most 5 MB and in the form the server stores them (lossy WebP, at most 256 by 256, not animated, no metadata). An account row that names a picture's path is refused. They wait, readable by the server, until you turn protection off, take them back (DELETE /me/protection/off/rows) or a day passes. A row sent again replaces the earlier one, so a retry is safe. 400 for a row that does not fit the inventory or holds more JSON values than its length allows (one per 8 bytes) or for a picture in another form, 409 conflict when protection is off or more rows would wait than any vault holds (`reason` rows_full), 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_rows_staged" })
		.input(stageProtectionRowsSchema)
		.output(stageProtectionRowsResultSchema),
	dropStagedRows: v1
		.route({
			method: "DELETE",
			path: "/me/protection/off/rows",
			operationId: "dropStagedProtectionRows",
			tags: TAG,
			summary: "Stop turning protection off",
			description:
				"Removes every row you sent back. Protection stays on and the vault is untouched. 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_rows_dropped" })
		.output(dropStagedRowsResultSchema),
	turnOff: v1
		.route({
			method: "POST",
			path: "/me/protection/off",
			operationId: "turnProtectionOff",
			tags: TAG,
			summary: "Turn Advanced protection off",
			description:
				"Send it once every row is staged. In one step it checks the vault's head and the digest of the staged rows, writes the rows into their tables exactly as they were, stores your account pictures again (re-encoded, under new paths; at most 1,000, else 400), links your shared costs to your categories and envelopes again (where they were linked on a row you could see when protection turned on, or where you could file them today, and they still exist), deletes the vault's records, stores the receipt for your other devices, signs out every other session and turns protection off. Your keys and sign-in stay as they are. Needs the current sign-in secret (5 tries per session and 20 per account in 15 minutes, shared with every password check, then 429; a right one gives its try back; a wrong one is 400 wrong_password; 404 when you have no keys). 409 protection_rows_changed when the vault moved or the staged rows are not the ones you digested, 400 when a row names something that is not among the rows, or another person's row inside a JSON column (`rows` says which of yours, 20 at most), or cannot be stored as sent, or when only the settings row was sent back while the vault holds records and `nothingToRestore` is not set, or when the receipt names another head, 409 conflict when protection is off already (`reason` wrong_state) or was turned off 50 times (`reason` receipts_full): nothing changed in any of them. These refusals carry a `reason`. At most 20 turn-ons and turn-offs with a right secret in 15 minutes, then 429. One turn-off at a time for an account: while one runs or waits, another is 409 idempotency_in_progress at once; send it again after a moment. 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_off" })
		.input(turnProtectionOffSchema)
		.output(turnProtectionOffResultSchema),
};
