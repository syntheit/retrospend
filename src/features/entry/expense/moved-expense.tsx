"use client";

import { dayKey } from "@retrospend/domain/time-zone";
import { useTranslations } from "next-intl";
import { formatMoney } from "~/components/money/format";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { useCategoryName } from "~/hooks/use-category-name";
import { Moved } from "../moved";
import type { EntryCatalog } from "../shared-ui";
import type { ExpenseDraft } from "./draft";
import { useDays } from "./expense-answers";
import type { Project } from "./expense-fields";
import type { DraftField } from "./rebase-draft";

/** The expense changed elsewhere while it was edited: what Save would replace of that, by its value. */
export function MovedExpense({
	both,
	dropped,
	saved,
	catalog,
	projects,
}: {
	both: readonly DraftField[];
	dropped: readonly DraftField[];
	saved: ExpenseDraft;
	catalog: EntryCatalog;
	projects: readonly Project[];
}) {
	const t = useTranslations("entry.expense");
	const tr = useTranslations("entry.rate");
	const locale = useMoneyLocale();
	const { displayName } = useCategoryName();
	const { dayLabel } = useDays(dayKey(new Date()));
	const { minor, currency, spread } = saved;
	const category = catalog.categories.find((c) => c.id === saved.categoryId);
	const project = projects.find((p) => p.id === saved.projectId);
	const words: Record<DraftField, () => string> = {
		amount: () =>
			(minor !== null &&
				formatMoney({ minor, currency }, { locale, cents: true })) ||
			saved.amountText,
		rate: () => tr("label"),
		title: () => saved.title,
		category: () => (category ? displayName(category.name) : t("category")),
		date: () => dayLabel(saved.date),
		project: () => project?.name ?? t("project"),
		split: () => t("split"),
		note: () => t("note"),
		location: () => saved.location || t("location"),
		spread: () =>
			spread === "one"
				? t("spreadOne")
				: t("spreadMonths", { count: Number(spread) }),
		exclude: () => t("exclude"),
	};
	return (
		<Moved
			isSplitDropped={dropped.length > 0}
			row="expense"
			what={both.map((f) => words[f]())}
		/>
	);
}
