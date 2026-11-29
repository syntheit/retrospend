/** What a device may keep outside the store for an envelope: no name. */
import type { TableRows } from "./port";

type EnvelopeRow = TableRows["envelopes"];

/**
 * The envelope columns that hold a person's free text. A src test holds this
 * list equal to the keys of FIELD_MAP.Envelope.columns, which the engine
 * cannot import (src/server/crypto/__tests__/engine-text-columns.test.ts).
 */
export const ENVELOPE_TEXT_COLUMNS = ["name"] as const;

export type TextFreeEnvelopeRow = Omit<
	EnvelopeRow,
	(typeof ENVELOPE_TEXT_COLUMNS)[number]
>;

/** The row as the device may hold it outside the store: every column except the name. */
export function envelopeWithoutText(row: EnvelopeRow): TextFreeEnvelopeRow {
	const out: Record<string, unknown> = { ...row };
	for (const column of ENVELOPE_TEXT_COLUMNS) delete out[column];
	return out as TextFreeEnvelopeRow;
}

/** One envelope an entry changed, as the device booked it: no name. A device edit never creates or deletes one, so both rows are there. */
export interface EnvelopeChange {
	readonly table: "envelopes";
	readonly id: string;
	readonly before: TextFreeEnvelopeRow;
	readonly after: TextFreeEnvelopeRow;
}
