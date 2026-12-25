import { useTranslations } from "use-intl";
import { useMoneyText } from "@/features/read/useMoneyText";
import { useDayText } from "@/features/recurring/ConfirmSheet";
import { CategoryTile, ListGroup, ListRow } from "@/ui/List";
import { MoneyAmount } from "@/ui/Money";
import { SkeletonRows } from "@/ui/Skeleton";
import { Text } from "@/ui/Text";
import type { StoppingRows } from "./useStoppingRows";

/** What stops turning protection on: each expense opens to be filed under a category of the person's own. */
export function StoppingExpenses({
	rows: { loading, expenses, offline, other, more },
	onOpen,
}: {
	rows: StoppingRows;
	onOpen: (id: string) => void;
}) {
	const t = useTranslations("protection");
	const day = useDayText();
	const money = useMoneyText();
	if (loading) return <SkeletonRows />;
	const lines = [
		more && expenses.length > 0 && t("stopping.more"),
		expenses.length > 0 && t("stopping.pick"),
		offline && t("reason.offline"),
		other && t("reason.rows_invalid"),
		expenses.length === 0 && !offline && !other && t("stopping.none"),
	].filter((line) => line !== false);
	return (
		<>
			{lines.map((line) => (
				<Text accessibilityRole="alert" key={line}>
					{line}
				</Text>
			))}
			{expenses.length > 0 ? (
				<ListGroup>
					{expenses.map(({ id, open, title, date, amount, home }) => (
						<ListRow
							accessibilityLabel={[
								title,
								day(date),
								money(amount),
								home ? money(home) : null,
							]
								.filter(Boolean)
								.join(", ")}
							chevron
							end={<MoneyAmount home={home} value={amount} />}
							key={id}
							lead={<CategoryTile category={null} />}
							onPress={() => onOpen(open)}
							sub={day(date)}
							title={title}
						/>
					))}
				</ListGroup>
			) : null}
		</>
	);
}
