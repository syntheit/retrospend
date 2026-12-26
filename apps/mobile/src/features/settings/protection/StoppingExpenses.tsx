import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useMoneyText } from "@/features/read/useMoneyText";
import { useDayText } from "@/features/recurring/ConfirmSheet";
import { useTheme } from "@/theme";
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
	const { state } = useSession();
	const { size } = useTheme();
	const own = state.status === "signedIn" ? state.me?.homeCurrency : null;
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
				// The sheet has its own gutter, and the group brings one.
				<View style={{ marginHorizontal: -size.gutter.phone }}>
					<ListGroup>
						{expenses.map(({ id, open, title, date, amount, ...expense }) => {
							// The server sends no home value for an expense already in the
							// home currency: that is no missing rate, the amount stands alone.
							const home = amount.currency === own ? undefined : expense.home;
							return (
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
							);
						})}
					</ListGroup>
				</View>
			) : null}
		</>
	);
}
