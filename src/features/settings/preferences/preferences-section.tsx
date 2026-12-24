"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import {
	LockedReason,
	useProtectedAccount,
} from "~/features/protection/protected-account";
import { SettingGroup, SettingRows } from "../setting-row";
import {
	SectionShell,
	SectionUnavailable,
	SkeletonRowsFor,
} from "../section-shell";
import { DefaultRows, DisplayRows, ThemeRow } from "./display-rows";
import { MoneyRows } from "./money-rows";
import { useGeneralSettings } from "./use-general-settings";

/** Preferences: Money, Display and Defaults, each row saving on change. */
export function PreferencesSection() {
	return useProtectedAccount() ? <LockedPreferences /> : <OpenPreferences />;
}

/** Protected: only the theme, which needs no server. */
function LockedPreferences() {
	const t = useTranslations("settingsV2");
	return (
		<SectionShell id="preferences" title={t("sections.preferences")}>
			<LockedReason />
			<SettingRows>
				<ThemeRow />
			</SettingRows>
		</SectionShell>
	);
}

function OpenPreferences() {
	const t = useTranslations("settingsV2");
	const { settings, isError, refetch, update, current } = useGeneralSettings();
	const writer = useMemo(() => ({ update, current }), [update, current]);
	return (
		<SectionShell id="preferences" title={t("sections.preferences")}>
			{settings ? (
				<>
					<SettingGroup first title={t("preferences.money")}>
						<MoneyRows settings={settings} writer={writer} />
					</SettingGroup>
					<SettingGroup title={t("preferences.display")}>
						<DisplayRows settings={settings} writer={writer} />
					</SettingGroup>
					<SettingGroup title={t("preferences.defaults")}>
						<DefaultRows settings={settings} writer={writer} />
					</SettingGroup>
				</>
			) : isError ? (
				<SectionUnavailable onRetry={() => void refetch()} />
			) : (
				<SkeletonRowsFor count={6} />
			)}
		</SectionShell>
	);
}
