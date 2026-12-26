import { useEffect } from "react";
import { AccessibilityInfo, Platform, View } from "react-native";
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
	// Sending is one row of its own.
	sending: 0,
};

/** E4 and O2: the steps of turning on or off (or of sending), and where it is. */
export function RunSteps({
	direction,
	empty,
	again,
	progress,
}: {
	direction: Direction;
	/** A `send` with nothing to send. */
	empty?: boolean;
	/** A `send` that goes on in a new vault. */
	again?: boolean;
	progress: Progress | null;
}) {
	const t = useTranslations("protection.run");
	const done = useTranslations("protection.methods")("done");
	const format = useFormatter();
	const { color, size, space } = useTheme();
	const at = progress ? ROW[progress.step] : 0;
	const on = direction === "on";
	const names =
		direction === "send"
			? [t(again ? "reading" : empty ? "switchingOff" : "sending")]
			: [
					t("reading"),
					on ? t("sealing") : t("unsealing"),
					t("verifying"),
					on ? t("switchingOn") : t("switchingOff"),
				];
	const current = names[at];
	// The step is announced as it starts, its counts are not.
	useEffect(() => {
		if (current) AccessibilityInfo.announceForAccessibility(current);
	}, [current]);
	const count =
		progress && progress.total > 0
			? t("count", {
					done: format.number(progress.done),
					total: format.number(progress.total),
				})
			: undefined;
	/** The mark and the spinner in words. */
	const spoken = (name: string, i: number) =>
		(i < at ? [name, done] : i === at ? [name, t("now"), count] : [name])
			.filter(Boolean)
			.join(", ");
	return (
		<View style={{ gap: space[3] }}>
			{/* The sheet keeps the gutter already, so the group gives its own up. */}
			<View style={{ marginHorizontal: -size.gutter.phone }}>
				<ListGroup>
					{names.map((name, i) => (
						<ListRow
							accessibilityLabel={spoken(name, i)}
							end={
								i < at ? (
									<Glyph
										color={color.positive}
										name="CircleCheck"
										size={size.icon.phone}
									/>
								) : i === at ? (
									Platform.OS === "ios" ? (
										// iOS draws no indicator: the step says it is running.
										<Text tone="fg2">{t("now")}</Text>
									) : (
										<LoadingIndicator size={space[6]} />
									)
								) : undefined
							}
							key={name}
							sub={i === at ? count : undefined}
							title={name}
						/>
					))}
				</ListGroup>
			</View>
			<Text tone="fg2">{t("keepOpen")}</Text>
		</View>
	);
}
