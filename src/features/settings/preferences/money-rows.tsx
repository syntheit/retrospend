"use client";

import {
	type NumberFormatOption,
	numberFormatExamples,
} from "@retrospend/domain/format";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useDateFormat } from "~/components/pickers/use-date-format";
import { Switch } from "~/components/ui/switch";
import { useHydrated } from "~/hooks/use-hydrated";
import { SelectField } from "../select-field";
import { SettingRow, SettingRows } from "../setting-row";
import { CurrencyField } from "./currency-field";
import { monthSpan } from "./month-span";
import {
	type GeneralSettings,
	type GeneralSettingsApi,
	useSaveSetting,
} from "./use-general-settings";

const DAYS = Array.from({ length: 28 }, (_, i) => String(i + 1));

/**
 * Money: home currency, the default for new expenses, number format, smart
 * formatting and the day the month starts. Monthly income is gone (money in
 * is recorded as income now, IMPLEMENTATION §1.1). The default rate type
 * arrives with M2 (docs/ui/GAPS.md). With no settings (protected account)
 * the rows are off and empty.
 */
export function MoneyRows({
	settings,
	writer,
}: {
	settings: GeneralSettings | null;
	writer: GeneralSettingsApi;
}) {
	const t = useTranslations("settingsV2.preferences");
	const save = useSaveSetting(writer);
	const dates = useDateFormat();
	const language = useLocale();
	const locked = !settings;
	const startDay = settings?.fiscalMonthStartDay ?? 1;
	// Read from the browser clock only after hydration, so the server HTML
	// matches when the two sit on either side of a month change.
	const hydrated = useHydrated();
	const span = hydrated && !locked ? monthSpan(new Date(), startDay) : null;
	const homeCurrency = settings?.homeCurrency ?? "";
	const defaultCurrency = settings?.defaultCurrency ?? homeCurrency;
	// Needs you's "Choose" arrives with ?pick=homeCurrency: open that picker once.
	const [askHome, setAskHome] = useState(false);
	useEffect(() => {
		const url = new URL(window.location.href);
		if (url.searchParams.get("pick") !== "homeCurrency") return;
		setAskHome(true);
		url.searchParams.delete("pick");
		window.history.replaceState(window.history.state, "", url);
	}, []);
	// Each option reads as the user's own amount, in the language's pattern.
	const formatOptions: { value: NumberFormatOption; label: string }[] = [];
	if (settings) {
		const examples = numberFormatExamples(settings.homeCurrency, language);
		formatOptions.push(
			{ value: "follow", label: t("numberFollow") },
			{ value: "comma_dot", label: examples.comma_dot },
			{ value: "dot_comma", label: examples.dot_comma },
			{ value: "space_comma", label: examples.space_comma },
		);
	}

	return (
		<SettingRows>
			<SettingRow label={t("homeCurrency")} labelFor="pf-home">
				<CurrencyField
					autoOpen={askHome && !locked}
					disabled={locked}
					id="pf-home"
					label={t("homeCurrency")}
					onChange={(code) =>
						void save("homeCurrency", code, {
							message: t("homeCurrencySaved", { code }),
						})
					}
					value={homeCurrency}
				/>
			</SettingRow>
			<SettingRow label={t("defaultCurrency")} labelFor="pf-default">
				<CurrencyField
					disabled={locked}
					id="pf-default"
					label={t("defaultCurrency")}
					onChange={(code) =>
						void save("defaultCurrency", code, {
							message: t("defaultCurrencySaved", { code }),
							fallback: homeCurrency,
						})
					}
					value={defaultCurrency}
				/>
			</SettingRow>
			<SettingRow label={t("numberFormat")} labelFor="pf-number-format">
				<SelectField
					disabled={locked}
					id="pf-number-format"
					onChange={(v) =>
						void save("numberFormat", v === "follow" ? null : v, {
							fallback: null,
						})
					}
					options={formatOptions}
					value={
						settings
							? (settings.numberFormat ?? "follow")
							: ("" as NumberFormatOption)
					}
				/>
			</SettingRow>
			<SettingRow label={t("smart")} labelFor="pf-smart" meta={t("smartMeta")}>
				<Switch
					// Unreadable while locked: the default, not a made-up "off".
					checked={settings?.smartCurrencyFormatting ?? true}
					disabled={locked}
					id="pf-smart"
					onCheckedChange={(on) =>
						void save("smartCurrencyFormatting", on, { fallback: true })
					}
				/>
			</SettingRow>
			<SettingRow
				label={t("monthStart")}
				labelFor="pf-start"
				meta={
					span
						? t("monthStartMeta", {
								start: dates.label.short(span.start),
								end: dates.label.short(span.end),
							})
						: undefined
				}
			>
				<SelectField
					disabled={locked}
					id="pf-start"
					onChange={(v) =>
						void save("fiscalMonthStartDay", Number(v), { fallback: 1 })
					}
					options={DAYS.map((d) => ({ value: d, label: d }))}
					value={locked ? "" : String(startDay)}
				/>
			</SettingRow>
		</SettingRows>
	);
}
