"use client";

import { ACCOUNT_GLYPHS } from "@retrospend/api-contract/accounts";
import {
	countryName,
	currenciesOfFlag,
	FLAG_CODES,
} from "@retrospend/domain/flag-codes";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import {
	PickerGroup,
	PickerItem,
	PickerList,
} from "~/components/pickers/picker-list";
import { AccountMark } from "~/components/rows/account-mark";
import { Button } from "~/components/ui/button";
import { Tip } from "~/components/ui/tooltip";
import { useUserSettings } from "~/hooks/use-user-settings";
import {
	type AccountIcon,
	logoCountry,
	logosForPicker,
	MONOGRAM_SLOTS,
	type PickedIcon,
} from "~/lib/account-icons";
import { BASE_CURRENCY } from "~/lib/constants";

/** What the picker hands back: a logo or color, or none (the default glyph). */
export type IconPick = PickedIcon | null;

/**
 * The content of the icon picker: the letter on a color, one searchable list
 * (the bundled logos by name, other name or country, the glyphs, the flags by
 * country name or currency code), and Upload image. It is the content, not the
 * trigger (put it in a PickerPopover). The logos used in the home currency's
 * country come first. Logos are drawn in their own color; nothing here is
 * fetched from outside the app.
 */
export function IconPicker({
	name,
	value,
	onPick,
	onUpload,
}: {
	/** The account's name: the letter on a color is its first letter. */
	name: string;
	value: AccountIcon | null;
	onPick: (pick: IconPick) => void;
	onUpload: () => void;
}) {
	const t = useTranslations("wealthPage.sheets.icon");
	const locale = useLocale();
	const { settings } = useUserSettings();
	const home = settings?.homeCurrency ?? BASE_CURRENCY;
	const logos = useMemo(
		() =>
			logosForPicker(home).map((logo) => {
				const main = logoCountry(logo.countries, home);
				return {
					...logo,
					names: logo.countries.map((c) => countryName(c, locale)),
					meta: main ? countryName(main, locale) : null,
				};
			}),
		[home, locale],
	);
	const chosen = (kind: AccountIcon["kind"], v: string) =>
		value?.kind === kind && value.value === v;
	return (
		<div className="flex flex-col gap-2">
			<div>
				<div className="text-fg-2 text-small px-2 py-1">{t("letters")}</div>
				<div className="flex flex-wrap gap-1 px-1">
					{MONOGRAM_SLOTS.map((slot) => (
						<Tip content={t(`colors.${slot}`)} key={slot}>
							<Button
								aria-label={t(`colors.${slot}`)}
								aria-pressed={chosen("MONOGRAM", slot)}
								className={
									chosen("MONOGRAM", slot) ? "bg-brand-soft" : undefined
								}
								icon
								kind="ghost"
								onClick={() => onPick({ kind: "MONOGRAM", value: slot })}
								size="sm"
							>
								<AccountMark
									icon={{ kind: "MONOGRAM", value: slot }}
									name={name}
									size="menu"
								/>
							</Button>
						</Tip>
					))}
				</div>
			</div>
			<PickerList empty={t("empty")} label={t("title")} placeholder={t("find")}>
				<PickerGroup heading={t("logos")}>
					<PickerItem
						keywords={[t("none")]}
						lead={null}
						onSelect={() => onPick(null)}
						selected={value === null}
						selectedLabel={t("selected")}
						value="none"
					>
						{t("none")}
					</PickerItem>
					{logos.map((b) => (
						<PickerItem
							key={b.slug}
							keywords={[b.title, b.slug, ...b.aliases, ...b.names]}
							lead={
								<AccountMark
									icon={{ kind: "BRAND", value: b.slug }}
									name={b.title}
									size="menu"
								/>
							}
							onSelect={() => onPick({ kind: "BRAND", value: b.slug })}
							selected={chosen("BRAND", b.slug)}
							selectedLabel={t("selected")}
							value={b.slug}
						>
							{b.title}
							{b.meta ? (
								<span className="ml-2 text-fg-3 text-meta">
									{b.meta}
								</span>
							) : null}
						</PickerItem>
					))}
				</PickerGroup>
				<PickerGroup heading={t("glyphs")}>
					{ACCOUNT_GLYPHS.map((slug) => (
						<PickerItem
							key={slug}
							keywords={[t(`glyph.${slug}`), slug]}
							lead={
								<AccountMark
									icon={{ kind: "GLYPH", value: slug }}
									name={slug}
									size="menu"
								/>
							}
							onSelect={() => onPick({ kind: "GLYPH", value: slug })}
							selected={chosen("GLYPH", slug)}
							selectedLabel={t("selected")}
							value={`glyph:${slug}`}
						>
							{t(`glyph.${slug}`)}
						</PickerItem>
					))}
				</PickerGroup>
				<PickerGroup heading={t("flags")}>
					{FLAG_CODES.map((code) => {
						const name = countryName(code, locale);
						return (
							<PickerItem
								key={code}
								keywords={[name, code, ...currenciesOfFlag(code)]}
								lead={
									<AccountMark
										icon={{ kind: "FLAG", value: code }}
										name={name}
										size="menu"
									/>
								}
								onSelect={() => onPick({ kind: "FLAG", value: code })}
								selected={chosen("FLAG", code)}
								selectedLabel={t("selected")}
								value={`flag:${code}`}
							>
								{name}
							</PickerItem>
						);
					})}
				</PickerGroup>
			</PickerList>
			<Button kind="secondary" onClick={onUpload}>
				{t("upload")}
			</Button>
		</div>
	);
}
