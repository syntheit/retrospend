/**
 * The movement writes as device money mutations, for the preview runner and
 * the Undo sheet: each is the write function LocalDb runs (so a preview is the
 * write), with the figures it can change. The ids and the figures are the
 * server's (envelope/movement.mutation.ts: envelope.assign, envelope.move,
 * envelope.cover touch Not planned yet, Left to spend and an envelope's Left);
 * src/server/services/__tests__/movement-conformance.pg.test.ts holds the
 * lists equal.
 *
 * The device's undo of one is a discard (undo.ts revert), never the server's
 * mirror rows (movements.ts).
 */
import {
	FIGURE_LEFT_TO_SPEND,
	FIGURE_NOT_PLANNED_YET,
} from "@retrospend/domain/envelope/verdict";
import {
	type AssignInput,
	assignEnvelope,
	type CoverInput,
	coverEnvelope,
	MOVEMENT_ASSIGN,
	MOVEMENT_COVER,
	MOVEMENT_MOVE,
	type MoveInput,
	moveMoney,
} from "./movement-write-local";
import { deviceMutation } from "./preview";

export const MOVEMENT_FIGURES = [
	FIGURE_NOT_PLANNED_YET,
	FIGURE_LEFT_TO_SPEND,
	"envelope.left",
] as const;

export const MOVEMENT_ASSIGN_MUTATION = deviceMutation({
	id: MOVEMENT_ASSIGN,
	touches: MOVEMENT_FIGURES,
	scope: (input: AssignInput) =>
		input.items[0] ? { envelopeId: input.items[0].envelopeId } : {},
	write: assignEnvelope,
});

export const MOVEMENT_MOVE_MUTATION = deviceMutation({
	id: MOVEMENT_MOVE,
	touches: MOVEMENT_FIGURES,
	scope: (input: MoveInput) => {
		const envelopeId = input.to ?? input.from;
		return envelopeId ? { envelopeId } : {};
	},
	write: moveMoney,
});

export const MOVEMENT_COVER_MUTATION = deviceMutation({
	id: MOVEMENT_COVER,
	touches: MOVEMENT_FIGURES,
	scope: (input: CoverInput) => ({ envelopeId: input.envelopeId }),
	write: coverEnvelope,
});
