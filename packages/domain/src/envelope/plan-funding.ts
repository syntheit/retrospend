/**
 * What a month's plan funding gave each envelope of a Limits book (SPEC
 * §5.6), net: the month's opening batch and every limit edit since. A row
 * taken back by an undo counts nothing. Pure: the server reads the rows from
 * Postgres, a device from its own store.
 */
import { type DecimalInput, dec } from "../precise-decimal";
import type { Minor, MonthKey } from "./types";
import { toMinor } from "./units";

/** A stored movement as this reads it. */
export interface FundingRow {
	id: string;
	month: MonthKey;
	fromEnvelopeId: string | null;
	toEnvelopeId: string | null;
	amount: DecimalInput;
	kind: string;
	revertsId: string | null;
}

export type PlanFunding = ReadonlyMap<string, Minor>;

/** `rows` hold at least the month's PLAN_FUND rows and the rows that undo one. */
export function planFunding(
	rows: readonly FundingRow[],
	month: MonthKey,
	currency: string,
): PlanFunding {
	const undone = new Set(rows.map((r) => r.revertsId));
	const net = new Map<string, Minor>();
	const add = (id: string | null, minor: Minor) => {
		if (id) net.set(id, (net.get(id) ?? 0) + minor);
	};
	for (const r of rows) {
		if (r.kind !== "PLAN_FUND" || r.month !== month || undone.has(r.id))
			continue;
		const minor = toMinor(dec(r.amount), currency);
		add(r.toEnvelopeId, minor);
		add(r.fromEnvelopeId, -minor);
	}
	return net;
}
