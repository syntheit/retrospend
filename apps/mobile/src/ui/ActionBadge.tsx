import { View } from "react-native";
import { useTheme } from "@/theme";
import { Text } from "./Text";

/** The most a badge counts to; more reads "9+". */
const BADGE_MAX = 9;

/**
 * The count on the corner of a 44 point button in the top bar, in the
 * attention fill; nothing at 0. The button's label says it too.
 */
export function ActionBadge({ count = 0 }: { count?: number }) {
	const { color, radius, space } = useTheme();
	if (count <= 0) return null;
	return (
		<View
			pointerEvents="none"
			style={{
				position: "absolute",
				top: space[1],
				right: space[1],
				minWidth: space[4],
				height: space[4],
				paddingHorizontal: space[1],
				borderRadius: radius.chip,
				backgroundColor: color.attentionBg,
				alignItems: "center",
				justifyContent: "center",
			}}
		>
			<Text
				style={{ color: color.attentionText }}
				tabular
				variant="meta"
				weight="semibold"
			>
				{count > BADGE_MAX ? `${BADGE_MAX}+` : String(count)}
			</Text>
		</View>
	);
}
