/**
 * What limit a Limits envelope has in a month, read from its row (web and
 * phone ask here). A limit set "Only this month" stores money and no target,
 * so no target alone does not mean no limit.
 *
 * A closed month's rows carry no target at all: there "month" says only that
 * the envelope had a limit, not that it was for that month alone.
 */
import type { EnvelopeRowDto } from "./dto";

export type LimitKind = "standing" | "month" | "none";

export function limitKind(
	e: Pick<EnvelopeRowDto, "target" | "assigned">,
): LimitKind {
	if (e.target) return "standing";
	return e.assigned.minor === 0 ? "none" : "month";
}
