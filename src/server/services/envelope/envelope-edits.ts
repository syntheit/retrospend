/**
 * Whether this server takes what a phone queues for an envelope edit (contract
 * 1.20.0): `expectedVersion` on set target, update and the undo of either (409
 * budget_envelope_changed; budget_undo_newer_first when a newer edit sits on
 * top), and the envelope's `version` in the answers and the sync row. Told to
 * apps as features.envelopeEdits; absent means online. The one owner, beside
 * BUDGET_MOVES and CATEGORY_WRITES.
 */
export const ENVELOPE_EDITS = true;
