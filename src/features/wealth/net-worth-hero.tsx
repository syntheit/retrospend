"use client";

import { getDecimalDigits } from "@retrospend/domain/currency-format";
import { useTranslations } from "next-intl";
import { useMemo, useState } from "react";
import { AllocationBar } from "~/components/charts/allocation-bar";
import {
	type AreaPoint,
	NetWorthArea,
} from "~/components/charts/net-worth-area";
import { Money } from "~/components/money/money";
import { useRowDates } from "~/components/rows/dates";
import { usePercent } from "~/components/rows/percent";
import { Segmented } from "~/components/ui/segmented";
import { useIsMobile } from "~/hooks/use-mobile";
import { RANGES, type WealthRange, type WealthView } from "./types";

/**
 * The hero's precision, shared by every figure in it: whole units for a
 * currency the formatter shows without cents (ARS, CLP...), else the
 * formatter's default. The formatter rounds; the page never does.
 */
const heroCents = (home: string) =>
	getDecimalDigits(home) === 0 ? false : ("auto" as const);

/**
 * The one hero (R3): net worth, its change over the chosen range, the area
 * chart with range chips and scrub, the assets by group bar, then liquid
 * assets and runway as key-value rows. Every number comes from the server view.
 */
export function NetWorthHero({ view }: { view: WealthView }) {
	const t = useTranslations("wealthPage");
	const { day, shortYear } = useRowDates();
	const phone = useIsMobile();
	const [range, setRange] = useState<WealthRange>("1M");
	const [scrub, setScrub] = useState<AreaPoint | null>(null);
	const empty = view.groups.length === 0;
	const { from } = view.ranges[range];
	const points = useMemo(
		() => view.series.filter((p) => p.date >= from),
		[view.series, from],
	);
	const long = spansYears(range);
	const cents = heroCents(view.home);
	return (
		<section aria-labelledby="nw-label">
			<div className="flex flex-wrap items-end gap-4">
				<div className="min-w-0 flex-1">
					<div className="text-fg-2 text-small" id="nw-label">
						{t("netWorth")}
					</div>
					<div className="text-fg text-hero my-1">
						{scrub?.value ? (
							<Money cents={cents} value={scrub.value} />
						) : (
							<Money cents={cents} value={view.netWorth} />
						)}
					</div>
					<div className="text-fg-2 text-small min-h-5">
						{scrub ? (
							<span className="text-fg font-semibold">
								{long ? shortYear(scrub.date) : day(scrub.date)}
							</span>
						) : (
							<Change range={range} view={view} />
						)}
					</div>
				</div>
				{empty ? null : (
					<Segmented
						className="self-start max-md:w-full"
						full={phone}
						label={t("range")}
						onChange={setRange}
						options={RANGES.map((r) => ({ value: r, label: t(`ranges.${r}`) }))}
						value={range}
					/>
				)}
			</div>
			{empty ? (
				<p className="text-fg-2 text-small mt-3">{t("emptyTrend")}</p>
			) : (
				<div className="mt-3">
					<NetWorthArea
						currency={view.home}
						height={220}
						label={rangeLabel(range)}
						onScrub={setScrub}
						points={points}
					/>
				</div>
			)}
			{empty ? null : <Allocation view={view} />}
			<KeyValues view={view} />
		</section>
	);
}

/** A year or more reaches back into another calendar year, so dates carry one. */
const spansYears = (range: WealthRange) =>
	range === "1Y" || range === "3Y" || range === "All";

/** How the chart's edge ticks read on each range. */
const rangeLabel = (range: WealthRange) => (spansYears(range) ? "year" : "day");

function Change({ view, range }: { view: WealthView; range: WealthRange }) {
	const t = useTranslations("wealthPage");
	const percent = usePercent();
	const { shortYear } = useRowDates();
	const { change, from } = view.ranges[range];
	if (!change || view.groups.length === 0) return null;
	const { amount, basis, since } = change;
	return (
		<span>
			<Money cents={heroCents(view.home)} sign="exceptZero" value={amount} />
			{basis != null ? (
				<span className="tabular-nums">
					{" "}
					({percent(basis, { signed: true })})
				</span>
			) : null}{" "}
			{range !== "All" && since === from
				? t(`changeIn.${range}`)
				: t("since", { date: shortYear(since) })}
		</span>
	);
}

function Allocation({ view }: { view: WealthView }) {
	const t = useTranslations("wealthPage");
	if (!view.allocation.length) return null;
	return (
		<div className="mt-6">
			<div className="text-fg-2 text-small mb-2">{t("assetsByGroup")}</div>
			<AllocationBar
				items={view.allocation.map((s) => ({
					id: s.key,
					label: t(`groups.${s.key}`),
					value: s.value,
					share: s.share,
					series: s.series ?? 1,
				}))}
				legend="inline"
			/>
		</div>
	);
}

function KeyValues({ view }: { view: WealthView }) {
	const t = useTranslations("wealthPage");
	const cents = heroCents(view.home);
	return (
		<dl className="mt-3 flex flex-col">
			<div className="min-h-row border-line text-fg-2 text-body flex items-center gap-2 border-t">
				<dt className="flex-1">{t("liquidAssets")}</dt>
				<dd className="text-fg font-semibold">
					<Money cents={cents} value={view.liquid} />
				</dd>
			</div>
			{view.runway ? (
				<div className="min-h-row border-line text-fg-2 text-body flex items-center gap-2 border-t">
					<dt className="flex-1">
						{t("runway")}{" "}
						<span className="text-fg-3 text-meta">
							{t.rich("runwayAt", {
								amount: () => (
									<Money cents={cents} value={view.runway?.monthly ?? null} />
								),
							})}
						</span>
					</dt>
					<dd className="text-fg font-semibold tabular-nums">
						{t("months", { months: view.runway.months })}
					</dd>
				</div>
			) : null}
		</dl>
	);
}
