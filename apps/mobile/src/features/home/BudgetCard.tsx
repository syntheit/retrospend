import type { Money } from "@retrospend/domain/money-minor";
import { router } from "expo-router";
import { Pressable, View } from "react-native";
import { useTranslations } from "use-intl";
import { useVerdictText } from "@/features/budget/useVerdictText";
import { useMoneyText } from "@/features/read/useMoneyText";
import { useTheme } from "@/theme";
import { Glyph } from "@/ui/Glyph";
import { MoneyAmount } from "@/ui/Money";
import { HAIRLINE } from "@/ui/metrics";
import { ProgressBar } from "@/ui/ProgressBar";
import { StatusText } from "@/ui/StatusText";
import { Text } from "@/ui/Text";
import { useHomeDates } from "./dates";
import { budgetStatusOf, type Glance } from "./source";

/** Home names no envelopes: the over verdicts it words never list any. */
const NO_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * The share of the plan spent and of the month gone, as bar geometry only
 * (no figure is shown from these). A plan of nothing has no bar.
 */
function barShares(
	{ total, spent }: { total: Money; spent: Money },
	{ day, days }: Glance["period"],
): { spent: number; time: number } | null {
	if (total.minor <= 0) return null;
	return {
		spent: Math.min(1, Math.max(0, spent.minor / total.minor)),
		time: Math.min(1, Math.max(0, day / days)),
	};
}

/** The spend bar: the spent share in accent, a mark for today. */
function SpendBar({ spent, time }: { spent: number; time: number }) {
	const { space } = useTheme();
	return (
		<View style={{ marginVertical: space[3] }}>
			<ProgressBar mark={time * 100} percent={spent * 100} weight="regular" />
		</View>
	);
}

/**
 * Home's budget card, its own part under the hero: Left to spend this month
 * with a day's allowance, a word when spending runs faster than planned and
 * the spend bar with a mark for today. What was spent is the hero above it and
 * what is not planned yet is a tile, so neither is said again here. Overspending
 * reads "Over plan this month", as the web's Home says it; a Limits book and an
 * over verdict with no overspending of its own read as on the Budget page. Nothing without a ready budget. Every
 * number is the server's figure; the whole card opens Budget.
 */
export function BudgetCard({ glance }: { glance: Glance }) {
	const t = useTranslations("mobile.home.card");
	const format = useMoneyText();
	const dates = useHomeDates();
	const verdictText = useVerdictText(NO_NAMES);
	const { color, radius, size, space } = useTheme();
	const status = budgetStatusOf(glance);
	if (!status) return null;
	const month = dates.month(glance.period.from);

	const label = status.label
		? verdictText(status.label)
		: status.kind === "left"
			? t("leftIn", { month })
			: t("overPlan");
	const sign = status.kind === "over" ? status.sign : "auto";
	// "-X left" says nothing: below zero the minus stands alone.
	const unit =
		status.kind === "left" && status.amount.minor >= 0 ? t("left") : null;
	// Over, the label and the figure say it all; the verdict's sentence would
	// say that figure again, so it stays on Budget.
	const sentence =
		status.kind === "over"
			? null
			: t("perDay", { amount: format(status.perDay), days: status.daysLeft });
	const faster = status.kind === "left" && status.faster;
	const shares =
		status.kind === "left" ? barShares(status, glance.period) : null;
	const spoken = [
		label,
		format(status.amount, { sign }),
		unit,
		sentence,
		faster ? t("faster") : null,
	]
		.filter(Boolean)
		.join(", ");

	return (
		<Pressable
			accessibilityLabel={spoken}
			accessibilityRole="button"
			accessible
			onPress={() => router.navigate("/budget")}
			style={({ pressed }) => ({
				padding: space[4],
				gap: space[1],
				backgroundColor: pressed ? color.raised : color.surface,
				borderWidth: HAIRLINE,
				borderColor: color.line,
				borderRadius: radius.panel,
			})}
		>
			<View
				style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}
			>
				<Glyph color={color.fg2} name="Wallet" size={size.icon.phone} />
				<Text numberOfLines={1} style={{ flex: 1 }} tone="fg2" variant="small">
					{label}
				</Text>
				<Glyph color={color.fg3} name="ChevronRight" size={size.icon.phone} />
			</View>
			<View
				style={{
					flexDirection: "row",
					alignItems: "baseline",
					gap: space[2],
					marginTop: space[1],
				}}
			>
				<MoneyAmount
					align="left"
					sign={sign}
					size="section"
					strong
					value={status.amount}
				/>
				{unit ? <Text tone="fg2">{unit}</Text> : null}
			</View>
			{sentence ? (
				<Text tone="fg2" variant="small">
					{sentence}
				</Text>
			) : null}
			{faster ? (
				<View style={{ marginTop: space[1] }}>
					<StatusText label={t("faster")} tone="attention" />
				</View>
			) : null}
			{shares ? <SpendBar {...shares} /> : null}
		</Pressable>
	);
}
