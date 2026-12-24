import * as z from "zod";
import { v1 } from "../common/meta";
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

export const turnProtectionOnSchema = z
	.object({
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
				"Your own rows of every table the protection inventory seals, whole, and your own links from shared costs to your categories and envelopes. Page until `nextCursor` is null. A row written while you page may be missing; turning on compares a digest and refuses. Answers protected_account once protection is on, and 501 when the server does not offer Advanced protection.",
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
				"Send it once every row of GET /me/protection/rows is sealed, uploaded and read back. In one step it checks that the vault's head and the digest of your rows are still what you sealed, deletes the plain rows, uploaded account pictures, imports, exports, stored answers, events and queued deliveries, signs out every other session and turns protection on. Shared costs stay readable by the server, without your own categories and envelopes. 409 protection_rows_changed when anything changed since you sealed: nothing was deleted, read the rows again. 409 protection_keys_missing without keys, 409 recovery_unavailable without a recovery key, 409 conflict when protection is on already or you are in a budget with someone else, 501 when the server does not offer Advanced protection.",
		})
		.meta({ scope: "vault", event: "user.protection_on" })
		.input(turnProtectionOnSchema)
		.output(turnProtectionOnResultSchema),
};
