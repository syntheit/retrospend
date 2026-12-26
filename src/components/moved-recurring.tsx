"use client";

import { toMinor } from "@retrospend/domain/money-minor";
import { dayKey } from "@retrospend/domain/time-zone";
import { useTranslations } from "next-intl";
import { formatMoney } from "~/components/money/format";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { useRowDates } from "~/components/rows/dates";
import { Moved } from "~/features/entry/moved";
import type { RecurringField, RecurringFormData } from "./use-recurring-form";

/** The recurring expense changed elsewhere while it was edited: what Save would replace of that, by its value. */
export function MovedRecurring({
	both,
	saved,
}: {
	both: readonly RecurringField[];
	saved: RecurringFormData;
}) {
	const t = useTranslations("recurring");
	const locale = useMoneyLocale();
	const { short } = useRowDates();
	const { amount, currency } = saved;
	const words: Record<RecurringField, () => string> = {
		amount: () =>
			formatMoney(
				{ minor: toMinor(String(amount), currency), currency },
				{ locale, cents: true },
			) ?? t("fieldAmount"),
		name: () => saved.name,
		categoryId: () => t("fieldCategory"),
		frequency: () => t("fieldFrequency"),
		nextDueDate: () => short(dayKey(saved.nextDueDate)),
		paymentSource: () => saved.paymentSource || t("fieldPaymentSource"),
		autoPay: () => t("fieldAutoPay"),
	};
	return <Moved row="recurring" what={both.map((f) => words[f]())} />;
}
