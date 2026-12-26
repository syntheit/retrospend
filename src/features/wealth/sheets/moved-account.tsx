"use client";

import { useTranslations } from "next-intl";
import { formatMoney } from "~/components/money/format";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { Moved } from "~/features/entry/moved";
import { readBalance } from "./balance";
import { useRateLabel } from "./rate-type-chips";
import type { AccountField, AccountForm } from "./use-account-form";

/** The account changed elsewhere while it was edited: what Save would replace of that, by its value. */
export function MovedAccount({
	both,
	saved,
}: {
	both: readonly AccountField[];
	saved: AccountForm;
}) {
	const t = useTranslations("wealthPage.sheets.account");
	const ti = useTranslations("wealthPage.sheets.icon");
	const tt = useTranslations("wealthPage.types");
	const locale = useMoneyLocale();
	const rateLabel = useRateLabel();
	const { type, currency, text } = saved;
	const minor = readBalance(text, locale, currency, type);
	const words: Record<AccountField, () => string> = {
		name: () => saved.name,
		type: () => tt(type),
		balance: () =>
			(minor !== null &&
				formatMoney({ minor, currency }, { locale, cents: true })) ||
			text,
		liquid: () => t("liquid"),
		rateType: () =>
			saved.rateType ? rateLabel(saved.rateType) : t("rateType"),
		apr: () => t("apr"),
		minimum: () => t("minimum"),
		due: () => t("dueDay"),
		icon: () => ti("label"),
	};
	return <Moved row="account" what={both.map((f) => words[f]())} />;
}
