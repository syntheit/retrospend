"use client";

import { useTranslations } from "next-intl";
import { useMemo } from "react";
import { SelectField } from "../select-field";
import { SettingRow } from "../setting-row";
import {
	type GeneralSettingsApi,
	useSaveSetting,
} from "./use-general-settings";

/** The browser's zone list, plus the stored zone when the browser spells it differently. */
function zoneOptions(current: string) {
	const zones = Intl.supportedValuesOf("timeZone");
	const all = zones.includes(current) ? zones : [current, ...zones];
	return all.map((zone) => ({ value: zone, label: zone.replaceAll("_", " ") }));
}

/**
 * Time zone: the zone the server reads days in when a request carries none
 * (the API, reminders). Set from the browser on the first visit, so it is
 * empty only until then. A protected account cannot read it: off and empty.
 */
export function TimeZoneRow({
	timeZone,
	writer,
	locked,
}: {
	locked?: boolean;
	timeZone: string | null;
	writer: GeneralSettingsApi;
}) {
	const t = useTranslations("settingsV2.preferences");
	const save = useSaveSetting(writer);
	const value = timeZone ?? "";
	const options = useMemo(() => (value ? zoneOptions(value) : []), [value]);
	if (!timeZone && !locked) return null;
	return (
		<SettingRow label={t("timeZone")} labelFor="pf-tz">
			<SelectField
				disabled={locked}
				id="pf-tz"
				onChange={(v) => void save("timeZone", v)}
				options={options}
				value={value}
			/>
		</SettingRow>
	);
}
