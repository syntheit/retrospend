/**
 * A local envelope version, as a placeholder. The server moves an envelope's
 * version by 1 for a write: SQL `version + 1` when the write names `name` (a
 * rename counts even when the name is the same text, the service never
 * compares), or the trigger `envelope_version_moves` when one of
 * ENVELOPE_VERSION_COLUMNS changes value and the writer did not move the
 * version itself, so a write that does both still moves it once. The device
 * applies the same rule to its own copy so a chain of local writes reads in
 * order. It never claims to know the server's version: the answer names it
 * and the ack adopts it (the M5 rule of one ack version per row), and an edit
 * never sends a placeholder as `expectedVersion` (envelope-edit-local.ts: the
 * base is read before the first queued edit moves it). This is the only place
 * a local envelope version moves.
 */
import {
	ENVELOPE_VERSION_COLUMNS,
	type EnvelopeVersionColumn,
} from "@retrospend/domain/envelope/envelope-version";
import type { EnvelopeRow } from "./book-rows";
import { sameValue } from "./equal";
import { sameDecimal } from "./wealth-columns";

/** One comparison per version column; a column added to the constant fails to compile here. */
const COLUMN_SAME: Record<
	EnvelopeVersionColumn,
	(a: EnvelopeRow, b: EnvelopeRow) => boolean
> = {
	groupId: (a, b) => a.groupId === b.groupId,
	icon: (a, b) => a.icon === b.icon,
	color: (a, b) => a.color === b.color,
	kind: (a, b) => a.kind === b.kind,
	sortOrder: (a, b) => a.sortOrder === b.sortOrder,
	// Decimals by value ("1500" and "1500.00"): a pulled row's text is the server's.
	targetAmount: (a, b) => sameDecimal(a.targetAmount, b.targetAmount),
	targetMode: (a, b) => a.targetMode === b.targetMode,
	targetCadence: (a, b) => a.targetCadence === b.targetCadence,
	targetMonthlyAmount: (a, b) =>
		sameDecimal(a.targetMonthlyAmount, b.targetMonthlyAmount),
	targetCurrency: (a, b) => a.targetCurrency === b.targetCurrency,
	targetDueDate: (a, b) => sameValue(a.targetDueDate, b.targetDueDate),
	targetRepeat: (a, b) => a.targetRepeat === b.targetRepeat,
	targetStartMonth: (a, b) => a.targetStartMonth === b.targetStartMonth,
	targetTemplateId: (a, b) => a.targetTemplateId === b.targetTemplateId,
	targetLiabilityId: (a, b) => a.targetLiabilityId === b.targetLiabilityId,
	leftoverRule: (a, b) => a.leftoverRule === b.leftoverRule,
	leftoverSweepToId: (a, b) => a.leftoverSweepToId === b.leftoverSweepToId,
	wealthAccountId: (a, b) => a.wealthAccountId === b.wealthAccountId,
	wealthDedicated: (a, b) => a.wealthDedicated === b.wealthDedicated,
	archivedAt: (a, b) => sameValue(a.archivedAt, b.archivedAt),
};

/** Whether the server would add 1 for this update; `renamed` is whether the write named `name`. */
export const movesEnvelopeVersion = (
	before: EnvelopeRow,
	after: EnvelopeRow,
	renamed: boolean,
): boolean =>
	renamed ||
	ENVELOPE_VERSION_COLUMNS.some((c) => !COLUMN_SAME[c](before, after));

/**
 * `after` with the version the server would give it. A row with no number
 * version (an older build's) keeps none: it never becomes a number by a guess.
 */
export const withLocalEnvelopeVersion = (
	before: EnvelopeRow,
	after: EnvelopeRow,
	renamed: boolean,
): EnvelopeRow => ({
	...after,
	version: Number.isInteger(before.version)
		? before.version + (movesEnvelopeVersion(before, after, renamed) ? 1 : 0)
		: before.version,
});
