/**
 * What a month's plan funding gave each envelope of a Limits book (SPEC
 * §5.6), net: the month's opening batch and every limit edit since. A row
 * taken back by an undo counts nothing. Pure: the server reads the rows from
 * Postgres, a device from its own store.
 */
import { type DecimalInput, dec } from "../precise-decimal";
import { addMonths } from "./calendar";
import { MONTH_FUNDING_KINDS } from "./month-close";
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

const isFunding = (kind: string) =>
	MONTH_FUNDING_KINDS.some((funding) => funding === kind);

/**
 * `rows` hold at least the month's rows of MONTH_FUNDING_KINDS and the rows
 * that undo one. An envelope the move from the old app gave money is in the
 * answer with 0: the month was funded, the envelope has no limit.
 */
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
		if (!isFunding(r.kind) || r.month !== month || undone.has(r.id)) continue;
		const minor = r.kind === "PLAN_FUND" ? toMinor(dec(r.amount), currency) : 0;
		add(r.toEnvelopeId, minor);
		add(r.fromEnvelopeId, -minor);
	}
	return net;
}

/**
 * Whether a month of a book that is a Limits book now ran as one: the open
 * months do, and so does every month since the last switch to Limits
 * (`planFundFrom` is the month after that switch; null for a book that began
 * as Limits). Before it, a month that was funded did (Limits, then income,
 * then Limits again). Nothing stored says so directly, so two months read
 * wrong: a Limits month before such a detour in which nothing had a limit
 * reads as income, and one funded as Limits whose book went to income before
 * it closed reads as Limits.
 */
export function ranAsLimits(p: {
	month: MonthKey;
	currentMonth: MonthKey;
	planFundFrom: MonthKey | null;
	funding: PlanFunding;
}): boolean {
	return (
		p.month >= p.currentMonth ||
		p.planFundFrom === null ||
		p.month >= addMonths(p.planFundFrom, -1) ||
		p.funding.size > 0
	);
}
