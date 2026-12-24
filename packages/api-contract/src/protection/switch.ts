import * as z from "zod";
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

/**
 * The vault's head: the one record every upload moves, so its version says
 * whether another device wrote since this one looked.
 */
export const vaultHeadSchema = z
	.object({
		id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
		version: z.int().min(1),
	})
	.meta({ id: "VaultHead" });

const digestSchema = z.string().regex(KEY_TEXT);

const authKeySchema = z.string().regex(KEY_TEXT).meta({
	description:
		"The sign-in secret you derived from your current password, base64url, 43 characters. Counted as a try, like a password change.",
});

export const turnProtectionOnSchema = z
	.object({
		authKey: authKeySchema,
		head: vaultHeadSchema.meta({
			description: "The vault's head record and the version you last wrote.",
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
			description: "The vault's head record and the version you last pulled.",
		}),
		digest: digestSchema.meta({
			description:
				"The digest over every row you uploaded, computed as for turning on.",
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
export type TurnProtectionOff = z.infer<typeof turnProtectionOffSchema>;
export type VaultHead = z.infer<typeof vaultHeadSchema>;
export type TurnProtectionOn = z.infer<typeof turnProtectionOnSchema>;
export type ProtectionRowsQuery = z.infer<typeof protectionRowsQuerySchema>;
export type ProtectionRowsDto = z.infer<typeof protectionRowsSchema>;

/**
 * Turning Advanced protection on and off (e2ee-plan-2026-12-24 part 6). Only a
 * signed-in session may (scope `vault`): no token, API key or device session.
 */
export const protectionSwitchContract = {
	exportRows: v1
		.route({
			method: "GET",
			path: "/me/protection/rows",
			operationId: "exportProtectionRows",
			tags: TAG,
			summary: "Every row that turning protection on would seal",
			description:
				"Your own rows of every table the protection inventory seals, whole, your own links from shared costs to your categories and envelopes, and the bytes of the pictures you uploaded for your accounts (`AccountPicture`). The server deletes those files when protection turns on, so seal them like any row: the digest covers them. An account with a picture has no path in its row. Page until `nextCursor` is null. A row written while you page may be missing; turning on compares a digest and refuses. Answers protected_account once protection is on, and 501 when the server does not offer Advanced protection.",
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
				"Send it once every row of GET /me/protection/rows is sealed, uploaded and read back. In one step it checks that the vault's head and the digest of your rows are still what you sealed, deletes the plain rows, uploaded account pictures, imports, exports, stored answers, events and queued deliveries, signs out every other session and turns protection on. Shared costs, and every expense in a project even when nobody else is in it, stay readable by the server, without your own categories and envelopes. Needs the current sign-in secret (5 tries per session and 20 per account in 15 minutes, shared with every password check, then 429; a wrong one is 400 wrong_password; 404 when you have no keys). 409 protection_rows_changed when anything changed since you sealed: nothing was deleted, read the rows again. 409 recovery_unavailable without a recovery key, 409 conflict when protection is on already or you are in a budget with someone else, 501 when the server does not offer Advanced protection.",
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
				"1 to 500 opened rows, in the form GET /me/protection/rows gave them, pictures included. An account row that names a picture's path is refused. They wait, readable by the server, until you turn protection off, take them back (DELETE /me/protection/off/rows) or a day passes. A row sent again replaces the earlier one, so a retry is safe. 400 for a row that does not fit the inventory, 409 conflict when protection is off, 501 when the server does not offer Advanced protection.",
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
				"Send it once every row is staged. In one step it checks the vault's head and the digest of the staged rows, writes the rows into their tables exactly as they were, stores your account pictures again (re-encoded, under new paths), links your shared costs to your categories and envelopes again where they still exist, deletes the vault's records, signs out every other session and turns protection off. Your keys and sign-in stay as they are. Needs the current sign-in secret (5 tries per session and 20 per account in 15 minutes, shared with every password check, then 429; a wrong one is 400 wrong_password; 404 when you have no keys). 409 protection_rows_changed when the vault moved or the staged rows are not the ones you digested, 400 when a row names something that is not among the rows or cannot be stored as sent, or when only the settings row was sent back while the vault holds records and `nothingToRestore` is not set, 409 conflict when protection is off already: nothing changed in any of them. 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_off" })
		.input(turnProtectionOffSchema)
		.output(turnProtectionOffResultSchema),
};
