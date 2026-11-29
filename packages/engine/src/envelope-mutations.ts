/**
 * The envelope edits as device money mutations, for the preview runner and
 * the Undo sheet: each is the write function LocalDb runs (so a preview is the
 * write), with the figures it can change. The ids and the figures are the
 * server's (envelope/crud.mutation.ts: envelope.setTarget and
 * envelope.updateEnvelope touch Not planned yet, Left to spend, Left in limits,
 * an envelope's Left and what the budget holds);
 * src/server/services/__tests__/envelope-edit-conformance.pg.test.ts holds the
 * ids, the figures and the scope equal.
 *
 * The device's undo of one is a discard (undo.ts revert) while it is unsent,
 * never the server's change log (change-undo.service.ts).
 */
import { FIGURE_BUDGET_HOLDS } from "@retrospend/domain/envelope/figures";
import {
	FIGURE_LEFT_IN_LIMITS,
	FIGURE_LEFT_TO_SPEND,
	FIGURE_NOT_PLANNED_YET,
} from "@retrospend/domain/envelope/verdict";
import {
	ENVELOPE_SET_TARGET,
	ENVELOPE_UPDATE,
	type SetTargetInput,
	setEnvelopeTarget,
	type UpdateEnvelopeInput,
	updateEnvelope,
} from "./envelope-edit-local";
import { deviceMutation } from "./preview";

export const ENVELOPE_EDIT_FIGURES = [
	FIGURE_NOT_PLANNED_YET,
	FIGURE_LEFT_TO_SPEND,
	FIGURE_LEFT_IN_LIMITS,
	"envelope.left",
	FIGURE_BUDGET_HOLDS,
] as const;

export const ENVELOPE_SET_TARGET_MUTATION = deviceMutation({
	id: ENVELOPE_SET_TARGET,
	touches: ENVELOPE_EDIT_FIGURES,
	scope: (input: SetTargetInput) => ({ envelopeId: input.envelopeId }),
	write: setEnvelopeTarget,
});

export const ENVELOPE_UPDATE_MUTATION = deviceMutation({
	id: ENVELOPE_UPDATE,
	touches: ENVELOPE_EDIT_FIGURES,
	scope: (input: UpdateEnvelopeInput) => ({ envelopeId: input.envelopeId }),
	write: updateEnvelope,
});
