"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import {
	LockedReason,
	useProtectedAccount,
} from "~/features/protection/protected-account";
import { SettingGroup } from "../setting-row";
import {
	SectionShell,
	SectionUnavailable,
	SkeletonRowsFor,
} from "../section-shell";
import { DefaultRows, DisplayRows } from "./display-rows";
import { MoneyRows } from "./money-rows";
import {
	type GeneralSettings,
	type GeneralSettingsApi,
	useGeneralSettings,
} from "./use-general-settings";

/** Preferences: Money, Display and Defaults, each row saving on change. */
export function PreferencesSection() {
	return useProtectedAccount() ? <LockedPreferences /> : <OpenPreferences />;
}

/** A protected account cannot save: nothing to write, nothing read to undo to. */
const LOCKED_WRITER: GeneralSettingsApi = {
	update: async () => undefined,
	current: () => undefined,
};

/** The three groups; `settings` is null where the account may not read them. */
function PreferenceGroups({
	settings,
	writer,
}: {
	settings: GeneralSettings | null;
	writer: GeneralSettingsApi;
}) {
	const t = useTranslations("settingsV2");
	return (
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
	);
}

/** Protected: every row, off, with one reason. The theme needs no server. */
function LockedPreferences() {
	const t = useTranslations("settingsV2");
	return (
		<SectionShell id="preferences" title={t("sections.preferences")}>
			<LockedReason className="mb-2" />
			<PreferenceGroups settings={null} writer={LOCKED_WRITER} />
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
				<PreferenceGroups settings={settings} writer={writer} />
			) : isError ? (
				<SectionUnavailable onRetry={() => void refetch()} />
			) : (
				<SkeletonRowsFor count={6} />
			)}
		</SectionShell>
	);
}
