"use client";

import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { useRowDates } from "~/components/rows/dates";
import { useIsMobile } from "~/hooks/use-mobile";
import type { EnvelopeGroupDto, GetMonthOutput } from "~/lib/schemas/envelope";
import { api } from "~/trpc/react";
import { BudgetInsights } from "./budget-insights";
import { BudgetNotice } from "./budget-notice";
import { BudgetRail } from "./budget-rail";
import { ClosedHero } from "./closed-hero";
import { DebtHero } from "./debt-hero";
import { GroupsList } from "./groups-list";
import { GroupsTable } from "./groups-table";
import { BudgetHero } from "./hero";
import { monthStartIso, shiftMonth } from "./months";
import type { BudgetActions } from "./use-budget-actions";
import {
	groupKey,
	groupStartsOpen,
	isLimits,
	namesById,
	pickNotice,
} from "./view-model";

/** Which groups the person folded or opened; each style starts its own way. */
function useFolds(style: GetMonthOutput["book"]["style"]) {
	const [folds, setFolds] = useState<Record<string, boolean>>({});
	const isOpen = (g: EnvelopeGroupDto) =>
		folds[groupKey(g)] ?? groupStartsOpen(style, g);
	const onToggle = (g: EnvelopeGroupDto) =>
		setFolds((f) => ({ ...f, [groupKey(g)]: !isOpen(g) }));
	return { isOpen, onToggle };
}

/**
 * A month that is not the plan: the verdict (or, for a closed month, what it
 * did), the one notice, then the envelopes by group with the rail beside.
 * `groups` are the ones the search and chips left.
 */
export function MonthContent({
	data,
	groups,
	filtering,
	actions,
}: {
	data: GetMonthOutput;
	groups: EnvelopeGroupDto[];
	filtering: boolean;
	actions: BudgetActions;
}) {
	const t = useTranslations("budgetPage");
	const isMobile = useIsMobile();
	const { month: monthName } = useRowDates();
	const folds = useFolds(data.book.style);
	const welcome = api.envelope.welcomeBackState.useQuery(undefined, {
		enabled: !data.book.paused,
		staleTime: 60_000,
	});
	// What Needs you says is waiting for the budget.
	const needsList = api.home.needsYou.useQuery(undefined, {
		enabled: !data.book.paused,
		staleTime: 60_000,
	});
	const needs = {
		startingMoney: !!needsList.data?.items.some(
			(i) => i.type === "budget.startingMoney",
		),
		reconcile: !!needsList.data?.items.some(
			(i) => i.type === "budget.reconcile",
		),
	};
	const key = data.month.key;
	const closed = data.month.state === "CLOSED";
	const names = useMemo(() => namesById(data.groups), [data.groups]);
	const notice = closed ? null : pickNotice(data, welcome.data, names, needs);
	const missing = [...new Set(data.missingRates.map((m) => m.currency))];
	const list = { ...folds, groups, actions, readOnly: closed, filtering };
	let columns: "plan" | "limits" | "closed" = "plan";
	if (closed) columns = "closed";
	else if (isLimits(data.book.style)) columns = "limits";
	return (
		<>
			{closed ? (
				<ClosedHero
					month={key}
					onOpenSummary={
						actions.can("monthSummary")
							? () => actions.sheet.open("monthSummary", { month: key })
							: undefined
					}
					over={data.verdict.over}
				/>
			) : data.book.style === "DEBT_PAYOFF" ? (
				<DebtHero actions={actions} data={data} />
			) : (
				<BudgetHero
					actions={actions}
					data={data}
					missing={missing}
					month={monthName(monthStartIso(key))}
					names={names}
					next={monthName(monthStartIso(shiftMonth(key, 1)))}
				/>
			)}
			{notice && (
				<div className="mb-6">
					<BudgetNotice actions={actions} data={data} notice={notice} />
				</div>
			)}
			<div className="@container">
				<div className="@4xl:flex @4xl:items-start @4xl:gap-12">
					<div className="min-w-0 flex-1">
						{groups.length === 0 ? (
							<p className="text-fg-2 text-body py-12 text-center">
								{t("table.noMatch")}
							</p>
						) : isMobile ? (
							<GroupsList {...list} columns={columns} />
						) : (
							<GroupsTable {...list} columns={columns} />
						)}
						{!filtering && <BudgetInsights month={key} />}
					</div>
					<div className="mt-8 @4xl:mt-0 @4xl:w-64 @4xl:shrink-0">
						<BudgetRail actions={actions} data={data} readOnly={closed} />
					</div>
				</div>
			</div>
		</>
	);
}
