/**
 * An envelope's stored target columns as one snapshot, so a "From now on"
 * limit can be undone exactly (kind, mode, cadence, currency and every
 * other target column come back as they were), and the PLAN_FUND delta that
 * moves this month's funding to a given amount (SPEC §5.6).
 */

import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { MONTH_FUNDING_KINDS } from "@retrospend/domain/envelope/month-close";
import {
	type PlanFunding,
	planFunding,
} from "@retrospend/domain/envelope/plan-funding";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import type { TargetSnapshot } from "~/lib/schemas/envelope-book";
import { Prisma } from "~prisma";
import type { NewMovement } from "./movement-state";

type Tx = Prisma.TransactionClient;

type TargetRow = {
	kind: TargetSnapshot["kind"];
	targetAmount: Prisma.Decimal | null;
	targetCurrency: string | null;
	targetMode: TargetSnapshot["targetMode"];
	targetCadence: TargetSnapshot["targetCadence"];
	targetMonthlyAmount: Prisma.Decimal | null;
	targetDueDate: Date | null;
	targetRepeat: string | null;
	targetTemplateId: string | null;
	targetLiabilityId: string | null;
	targetStartMonth: number | null;
};

export function snapshotOf(e: TargetRow): TargetSnapshot {
	return {
		kind: e.kind,
		targetAmount: e.targetAmount?.toString() ?? null,
		targetCurrency: e.targetCurrency,
		targetMode: e.targetMode,
		targetCadence: e.targetCadence,
		targetMonthlyAmount: e.targetMonthlyAmount?.toString() ?? null,
		targetDueDate: e.targetDueDate?.toISOString().slice(0, 10) ?? null,
		targetRepeat: e.targetRepeat,
		targetTemplateId: e.targetTemplateId,
		targetLiabilityId: e.targetLiabilityId,
		targetStartMonth: e.targetStartMonth,
	};
}

const dec = (v: string | null) => (v === null ? null : new Prisma.Decimal(v));

/** The update that writes a snapshot back. */
export function restoreData(s: TargetSnapshot) {
	return {
		kind: s.kind,
		targetAmount: dec(s.targetAmount),
		targetCurrency: s.targetCurrency,
		targetMode: s.targetMode,
		targetCadence: s.targetCadence,
		targetMonthlyAmount: dec(s.targetMonthlyAmount),
		targetDueDate: s.targetDueDate
			? new Date(`${s.targetDueDate}T00:00:00Z`)
			: null,
		targetRepeat: s.targetRepeat as Prisma.EnvelopeUpdateInput["targetRepeat"],
		targetTemplateId: s.targetTemplateId,
		targetLiabilityId: s.targetLiabilityId,
		targetStartMonth: s.targetStartMonth,
	};
}

/**
 * Refuses a stored target that follows a recurring expense or a debt the
 * person does not have: the snapshot is JSON, and the foreign key alone would
 * take anyone's. Row-level security shows only their own.
 */
export async function assertOwnTarget(
	tx: Tx,
	s: Pick<TargetSnapshot, "targetTemplateId" | "targetLiabilityId">,
) {
	const { targetTemplateId, targetLiabilityId } = s;
	const select = { id: true };
	const own =
		(!targetTemplateId ||
			(await tx.recurringTemplate.findUnique({
				where: { id: targetTemplateId },
				select,
			}))) &&
		(!targetLiabilityId ||
			(await tx.assetAccount.findUnique({
				where: { id: targetLiabilityId },
				select,
			})));
	if (!own)
		throw new EnvelopeError("INVALID", "what that target followed is gone");
}

/** What a month's plan funding gave each envelope: the rows that fund a month and the rows that undid one. */
export async function planFundingIn(
	tx: Tx,
	p: { bookId: string; month: MonthKey; currency: string },
): Promise<PlanFunding> {
	const funding = {
		month: p.month,
		kind: { in: [...MONTH_FUNDING_KINDS] },
	};
	const rows = await tx.budgetMovement.findMany({
		where: { bookId: p.bookId, OR: [funding, { reverts: funding }] },
		select: {
			id: true,
			month: true,
			fromEnvelopeId: true,
			toEnvelopeId: true,
			amount: true,
			kind: true,
			revertsId: true,
		},
	});
	return planFunding(rows, p.month, p.currency);
}

/** The PLAN_FUND row that adds `delta` to this month's funding, or takes it (none for 0). */
export function fundDelta(p: {
	id: string;
	envelopeId: string;
	month: MonthKey;
	delta: Minor;
}): NewMovement[] {
	const { delta } = p;
	if (delta === 0) return [];
	return [
		{
			id: p.id,
			month: p.month,
			from: delta > 0 ? null : p.envelopeId,
			to: delta > 0 ? p.envelopeId : null,
			minor: Math.abs(delta),
			kind: "PLAN_FUND",
			batchId: null,
		},
	];
}
