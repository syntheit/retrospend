/**
 * What limit a Limits envelope has in a month, read from its row (web and
 * phone ask here). A limit set "Only this month" stores no target, so the
 * server says with `hasLimit` whether there is one (month-totals.ts). A
 * server too old to say it is read by the target alone.
 *
 * A closed month's rows carry no target at all: there "month" says only that
 * the envelope had a limit, not that it was for that month alone.
 */
import type { EnvelopeRowDto } from "./dto";

export type LimitKind = "standing" | "month" | "none";

export function limitKind(
	e: Pick<EnvelopeRowDto, "target" | "hasLimit">,
): LimitKind {
	if (e.target) return "standing";
	return e.hasLimit ? "month" : "none";
}
