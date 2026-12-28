/**
 * The splits writes as money mutations (R30, R15): each previews as the
 * same write rolled back, and each returns what its undo needs.
 *
 * - envelope.setShareCategory: undo sets the previous category back.
 * - envelope.setProjectRouting: undo sets the previous routing back.
 * - envelope.forgive: undo is envelope.unforgive of the payment it wrote.
 * - envelope.unforgive: undo is envelope.forgive with the same input.
 */

import {
	FIGURE_LEFT_TO_SPEND,
	FIGURE_NOT_PLANNED_YET,
} from "@retrospend/domain/envelope/verdict";
import type {
	ForgiveInput,
	ForgiveResult,
	ProjectRoutingResult,
	SetProjectRoutingInput,
	SetShareCategoryInput,
	ShareCategoryResult,
	UnforgiveInput,
} from "~/lib/schemas/envelope";
import type { Prisma } from "~prisma";
import type { MoneyMutation } from "../preview/types";
import { DEFAULT_ENVELOPE, FIGURE_HELD_FOR_OTHERS } from "./figures";
import {
	forgive,
	forgivenValue,
	setProjectRouting,
	setShareCategory,
	unforgive,
} from "./splits.service";

const BUDGET = [FIGURE_NOT_PLANNED_YET, FIGURE_LEFT_TO_SPEND];
const OWED = [...BUDGET, FIGURE_HELD_FOR_OTHERS, "owed.owedToYou"];

export const setShareCategoryMutation: MoneyMutation<
	SetShareCategoryInput,
	ShareCategoryResult
> = {
	id: "envelope.setShareCategory",
	touches: BUDGET,
	run: async (tx, input, actor) => {
		const value = await setShareCategory(tx, actor.userId, input);
		return {
			value,
			undo: {
				kind: "revert",
				mutation: "envelope.setShareCategory",
				rows: [{ table: "split_participant", id: value.shareId }],
			},
		};
	},
};

const putRouting = async (
	tx: Prisma.TransactionClient,
	userId: string,
	input: SetProjectRoutingInput,
	past?: "kept" | "rewritten",
) => {
	const value = await setProjectRouting(tx, userId, input, new Date(), past);
	return {
		value,
		undo: {
			kind: "revert" as const,
			mutation: "envelope.setProjectRouting",
			rows: [{ table: "project_participant", id: value.participantId }],
		},
	};
};

export const setProjectRoutingMutation: MoneyMutation<
	SetProjectRoutingInput,
	ProjectRoutingResult
> = {
	id: "envelope.setProjectRouting",
	touches: [...BUDGET, FIGURE_HELD_FOR_OTHERS],
	scope: (input) => ({ projectId: input.projectId }),
	run: (tx, input, actor) => putRouting(tx, actor.userId, input),
};

/**
 * The setting put back from an undo token. A token without `routesKept` is
 * from before closed months kept the setting, so they go back with it.
 */
export const undoProjectRoutingMutation: MoneyMutation<
	SetProjectRoutingInput & { routesKept?: true },
	ProjectRoutingResult
> = {
	...setProjectRoutingMutation,
	run: (tx, { routesKept, ...input }, actor) =>
		putRouting(tx, actor.userId, input, routesKept ? "kept" : "rewritten"),
};

export const forgiveMutation: MoneyMutation<ForgiveInput, ForgiveResult> = {
	id: "envelope.forgive",
	touches: [...OWED, "balance.person", "envelope.left"],
	scope: (input) => ({
		personId: `${input.participant.type}:${input.participant.id}`,
		envelopeId: input.envelopeId ?? DEFAULT_ENVELOPE,
	}),
	run: async (tx, input, actor) => {
		const now = new Date();
		const ids = await forgive(tx, actor.userId, input, now);
		return {
			value: {
				paymentId: input.id,
				amount: { minor: input.amountMinor, currency: input.currency },
				charged: await forgivenValue(tx, actor.userId, ids, now),
				envelopeId: input.envelopeId,
			},
			undo: {
				kind: "revert",
				mutation: "envelope.unforgive",
				rows: [{ table: "payment", id: input.id }],
			},
		};
	},
};

export const unforgiveMutation: MoneyMutation<
	UnforgiveInput,
	{ paymentId: string }
> = {
	id: "envelope.unforgive",
	touches: OWED,
	run: async (tx, input, actor) => {
		const value = await unforgive(tx, actor.userId, input);
		return {
			value,
			undo: {
				kind: "revert",
				mutation: "envelope.forgive",
				rows: [{ table: "payment", id: value.paymentId }],
			},
		};
	},
};
