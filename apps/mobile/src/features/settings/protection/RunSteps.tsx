import { View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";
import type { Progress, TurnOnStep } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Glyph } from "@/ui/Glyph";
import { ListGroup, ListRow } from "@/ui/List";
import { LoadingIndicator } from "@/ui/LoadingIndicator";
import { Text } from "@/ui/Text";
import type { Direction } from "./run";

/** Which of the four rows each step is; checking belongs to reading. */
const ROW: Record<TurnOnStep, number> = {
	checking: 0,
	reading: 0,
	sealing: 1,
	verifying: 2,
	finishing: 3,
};

/** E4 and O2: the steps of turning on or off, and where it is. */
export function RunSteps({
	direction,
	progress,
}: {
	direction: Direction;
	progress: Progress | null;
}) {
	const t = useTranslations("protection.run");
	const format = useFormatter();
	const { color, size, space } = useTheme();
	const at = progress ? ROW[progress.step] : 0;
	const on = direction === "on";
	const names = [
		t("reading"),
		on ? t("sealing") : t("unsealing"),
		t("verifying"),
		on ? t("switchingOn") : t("switchingOff"),
	];
	return (
		<View style={{ gap: space[3] }}>
			<ListGroup>
				{names.map((name, i) => (
					<ListRow
						end={
							i < at ? (
								<Glyph
									color={color.positive}
									name="CircleCheck"
									size={size.icon.phone}
								/>
							) : i === at ? (
								<LoadingIndicator size={space[6]} />
							) : undefined
						}
						key={name}
						sub={
							i === at && progress && progress.total > 0
								? t("count", {
										done: format.number(progress.done),
										total: format.number(progress.total),
									})
								: undefined
						}
						title={name}
					/>
				))}
			</ListGroup>
			<Text accessibilityLiveRegion="polite" tone="fg2">
				{t("keepOpen")}
			</Text>
		</View>
	);
}
