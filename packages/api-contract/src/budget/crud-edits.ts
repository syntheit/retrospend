/** Envelope edits: targets, create, update, combine, archive, starting money, undo. The web re-exports the outputs and the update and undo inputs; its target input (minor units) is built over the one setTarget wrapper below. What is still written twice is kept equal by a test. */
import * as z from "zod";
import { moneySchema } from "../common/money";
import { userText } from "../common/user-text";
import { idSchema, timestampSchema } from "../core";
import {
	clientIdSchema,
	envelopeKindSchema,
	isoDateSchema,
	nonNegativeAmount,
} from "./basics";
import { targetSnapshotSchema } from "./book-write";
import { targetInputSchema } from "./inputs";
import { movementResultSchema } from "./read";
import { closedMonthsSchema } from "./writes";

/** A category link that moved: from the envelope that had it (null: none) to the one that has it now (null: none). */
export const routedCategorySchema = z.object({
	categoryId: idSchema,
	from: idSchema.nullable(),
	to: idSchema.nullable(),
});

/** An envelope's Left in the current month before and after an edit (RC-5: every line listed). */
export const leftChangeSchema = z.object({
	id: idSchema,
	before: moneySchema,
	after: moneySchema,
});

export const changeIdSchema = z.object({
	/** Client id of the edit: it names the edit for its undo. Used once: sending it again is refused (ID_REUSED, 409, assertNewChange), never written twice. Over v1 the same Idempotency-Key replays the first answer for 24 hours instead. */
	id: clientIdSchema,
});

/** An envelope's version: it moves when the envelope's kind, target, group, order, icon, color, leftover rule, Wealth link or archive state changes, and when a rename or an undo of one is written. */
export const envelopeVersionSchema = z.int().min(0).meta({
	description:
		"The envelope's version. It moves when its kind, target, group, order, icon, color, leftover rule, Wealth link or archive state changes, and on a rename.",
});

/** The guard an envelope edit sends: the version it read, refused with 409 budget_envelope_changed when the envelope moved. */
export const envelopeExpectedVersionSchema = envelopeVersionSchema
	.optional()
	.meta({
		description:
			"The `version` you last read. If the envelope has another version now, the answer is 409 with reason budget_envelope_changed and nothing is written. Left out, nothing is checked.",
	});

// ── Target ──────────────────────────────────────────────────────────────────

/**
 * What a set-target input holds besides the target itself, and its one cross
 * rule, written once. The contract's own target is decimal text; the web's is
 * minor units (the same shape with `<name>Minor`), so each builds its input
 * as `changeIdSchema.extend({ ...setTargetFields, target: <its target>.nullable() }).refine(...setTargetRule)`.
 */
export const setTargetFields = {
	envelopeId: idSchema,
	/** What it is for. NONE has no target; the others take the matching target input. */
	kind: envelopeKindSchema,
	expectedVersion: envelopeExpectedVersionSchema,
};

/** `.refine(...setTargetRule)`: No target goes with kind NONE, every other kind takes one. */
export const setTargetRule: [
	(v: { kind: string; target: unknown }) => boolean,
	{ message: string; path: string[] },
] = [
	(v) => (v.kind === "NONE") === (v.target === null),
	{
		message: "No target takes no target input, every other kind takes one",
		path: ["target"],
	},
];

export const setTargetInputSchema = changeIdSchema
	.extend({
		...setTargetFields,
		/** Monthly: amount, mode, cadence. Bill: amount, due date, repeat, or follows a recurring expense or a debt. Savings: any two of amount, date, monthly. A foreign `currency` stays as typed (D25). */
		target: targetInputSchema.nullable(),
	})
	.refine(...setTargetRule);

export const setTargetResultSchema = z.object({
	changeId: idSchema,
	envelopeId: idSchema,
	/** The stored target now. */
	target: targetSnapshotSchema,
	/** The stored target before: what the undo writes back. */
	previous: targetSnapshotSchema,
	/** As typed, in its own currency (a foreign target keeps it); null without an amount. */
	typed: moneySchema.nullable(),
	/** The same target in the book currency at today's rate; null without an amount or a rate. */
	inBook: moneySchema.nullable(),
	/** A foreign target with no rate today (R14): the need reads 0 and says so. */
	incomplete: z.boolean(),
	/** The envelope's version after the write. */
	version: envelopeVersionSchema,
});

// ── Create, update, combine, archive ───────────────────────────────────────

export const createEnvelopeInputSchema = z.object({
	/** Client id of the new envelope; it names the edit for its undo too. */
	id: clientIdSchema,
	name: userText("envelope.name", 64),
	/** null: no group. */
	groupId: idSchema.nullable(),
	kind: envelopeKindSchema.default("NONE"),
	/** Needs the matching kind; omitted: no target. */
	target: targetInputSchema.optional(),
	/** A category lives in one envelope, so it moves here from where it was. */
	categoryIds: z.array(idSchema).max(200).default([]),
	icon: z.string().max(32).optional(),
});

export const routedResult = {
	changeId: idSchema,
	/** Categories whose link moved. Closed months keep the routing they closed with (B7). */
	routed: z.array(routedCategorySchema),
};

export const createEnvelopeResultSchema = movementResultSchema.extend({
	...routedResult,
	envelopeId: idSchema,
	/** Current-month Left of every envelope the edit touched, each as before and after. */
	left: z.array(leftChangeSchema),
});

export const updateEnvelopeInputSchema = changeIdSchema
	.extend({
		envelopeId: idSchema,
		/** Send it only when it changed: a name that is present is a rename and moves the version, even when it equals the stored one. */
		name: userText("envelope.name", 64).optional(),
		/** null: out of its group. */
		groupId: idSchema.nullable().optional(),
		/** The full list of categories it covers. */
		categoryIds: z.array(idSchema).max(200).optional(),
		expectedVersion: envelopeExpectedVersionSchema,
	})
	.refine(
		(v) =>
			v.name !== undefined ||
			v.groupId !== undefined ||
			v.categoryIds !== undefined,
		{ message: "Nothing to change" },
	);

export const updateEnvelopeResultSchema = movementResultSchema.extend({
	...routedResult,
	envelopeId: idSchema,
	renamed: z.object({ from: z.string(), to: z.string() }).nullable(),
	group: z
		.object({ from: idSchema.nullable(), to: idSchema.nullable() })
		.nullable(),
	left: z.array(leftChangeSchema),
	/** The envelope's version after the write. */
	version: envelopeVersionSchema,
});

export const mergeEnvelopesInputSchema = changeIdSchema
	.extend({
		/** The envelope that stays and takes the others' money, categories, rules and targets. */
		intoId: idSchema,
		fromIds: z.array(idSchema).min(1).max(20),
		/** A new name for the envelope that stays. */
		name: userText("envelope.name", 64).optional(),
	})
	.refine((v) => new Set(v.fromIds).size === v.fromIds.length, {
		message: "an envelope appears once",
		path: ["fromIds"],
	})
	.refine((v) => !v.fromIds.includes(v.intoId), {
		message: "an envelope cannot be combined into itself",
		path: ["fromIds"],
	});

export const mergeEnvelopesResultSchema = movementResultSchema.extend({
	...routedResult,
	intoId: idSchema,
	fromIds: z.array(idSchema),
	renamed: z.object({ from: z.string(), to: z.string() }).nullable(),
	left: z.array(leftChangeSchema),
	rules: z.array(idSchema),
	projectRoutes: z.array(idSchema),
	closedMonths: closedMonthsSchema.optional(),
	/** Envelopes whose leftovers swept to a combined one and now sweep to the one that stays. */
	sweeps: z.array(idSchema),
	groupMains: z.array(idSchema),
	payoffPlan: z.boolean(),
	/** The stayer's target before and after; `summed` counts the targets added to it, `dropped` the ones that could not be. */
	target: z.object({
		before: targetSnapshotSchema,
		after: targetSnapshotSchema,
		summed: z.number().int().min(0),
		dropped: z.number().int().min(0),
	}),
});

export const archiveEnvelopeInputSchema = changeIdSchema.extend({
	envelopeId: idSchema,
});

export const archiveEnvelopeResultSchema = movementResultSchema.extend({
	...routedResult,
	envelopeId: idSchema,
	left: z.array(leftChangeSchema),
	/** Active income rules that named it: their lines are left out from now on. */
	rulesLeftOut: z.array(idSchema),
	/** Projects that counted your shares in it: they count by category now. */
	projectRoutes: z.array(idSchema),
	closedMonths: closedMonthsSchema.optional(),
});

// ── Starting money (D34) ────────────────────────────────────────────────────

export const confirmStartingMoneyInputSchema = changeIdSchema.extend({
	/** "How much do you have right now?" in the book currency; 0 is an answer. */
	amount: nonNegativeAmount,
});

export const confirmStartingMoneyResultSchema = z.object({
	changeId: idSchema,
	/** What you said you have right now. */
	amount: moneySchema,
	/** Signed: what you have minus what the budget held. Above 0 it is the money in row (what you have plus what was already spent since the start); below 0 the budget held more than you have and this is the OUT Adjustment. 0: no row. */
	booked: moneySchema,
	/** booked - amount: "Includes X already spent since <since>". Below 0 when money in was already recorded. */
	alreadySpent: moneySchema,
	/** The book's first day. */
	since: isoDateSchema,
	/** The money in row written; null when none was needed. */
	expenseId: idSchema.nullable(),
	/** The OUT Adjustment written when the budget held more than you have. */
	adjustmentId: idSchema.nullable(),
	confirmedAt: timestampSchema,
});

// ── Undo ────────────────────────────────────────────────────────────────────

export const undoChangeInputSchema = z.object({
	/** The id of the edit to undo (the `changeId` it returned). */
	id: idSchema,
	/** For the undo of a target or an update only (ignored for the other kinds): the version you last read of the envelope, not the one the edit left. A newer version is refused with 409 budget_envelope_changed, so the undo never writes over a change the edit's own record does not know. */
	expectedVersion: envelopeExpectedVersionSchema,
});

export const undoChangeResultSchema = movementResultSchema.extend({
	changeId: idSchema,
	kind: z.enum([
		"SET_TARGET",
		"CREATE",
		"UPDATE",
		"MERGE",
		"ARCHIVE",
		"CONFIRM_STARTING_MONEY",
	]),
	envelopeId: idSchema.nullable(),
	/** The envelope's version after the undo; null when the undo deleted it or the edit had no envelope. */
	version: envelopeVersionSchema.nullable(),
});
