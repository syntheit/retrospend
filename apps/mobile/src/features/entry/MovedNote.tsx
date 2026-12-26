import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useList } from "@/lib/list";
import { useFormatMoney, useMoneyLocale } from "@/lib/money";
import { Text } from "@/ui/Text";
import { amountMinor } from "./draft";
import type { DraftField } from "./rebaseDraft";
import type { EntryCatalog } from "./types";
import type { MovedEntry } from "./useEntryForm";
import { useDayWords } from "./WhenPanel";

/**
 * Said once the open expense changed elsewhere, also by someone it is shared
 * with: what Save would replace of that change, by its value, or that the
 * rest of the form is the newer expense's.
 */
export function MovedNote({
	moved,
	catalog,
}: {
	moved: MovedEntry;
	catalog: Pick<EntryCatalog, "categories">;
}) {
	const t = useTranslations("mobile.composer");
	const tm = useTranslations("moved");
	const { format } = useFormatMoney();
	const locale = useMoneyLocale();
	const list = useList();
	const day = useDayWords();
	const { both, saved, splitDropped } = moved;

	const amount = () => {
		const minor = amountMinor(saved.amountText, locale, saved.currency);
		const money = minor === null ? null : { minor, currency: saved.currency };
		return format(money, { cents: true }) ?? saved.amountText;
	};
	const category = () =>
		catalog.categories.find((c) => c.id === saved.categoryId)?.name ??
		saved.editing?.category?.name ??
		t("category");
	const words: Record<DraftField, () => string> = {
		amount,
		category,
		rate: () => t("rate.title"),
		title: () => saved.title,
		date: () => day.short(saved.date),
		note: () => t("note"),
		location: () => saved.location || t("location"),
		spread: () =>
			saved.spread ? t("spreadMonths", { count: saved.spread }) : t("spread"),
		exclude: () => t("exclude"),
		split: () => t("split.title"),
	};
	const lines = [
		splitDropped && tm("split"),
		both.length > 0 &&
			tm("replaces", { what: list(both.map((field) => words[field]())) }),
	].filter((line) => line !== false);
	return (
		<View accessibilityLiveRegion="polite">
			{(lines.length > 0 ? lines : [tm("expense")]).map((line) => (
				<Text key={line} tone="attention" variant="small">
					{line}
				</Text>
			))}
		</View>
	);
}
