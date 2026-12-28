import type { ReactNode } from "react";
import { View } from "react-native";
import { useTheme } from "@/theme";
import { HAIRLINE } from "@/ui/metrics";
import { Text } from "@/ui/Text";

export interface Point {
	key: string;
	title: string;
	text?: string;
	/** An action under it. */
	action?: ReactNode;
}

/** What a step says before or after a change: short points, each its fact and what it means, a hairline between them. */
export function Points({ points }: { points: readonly Point[] }) {
	const { color, space } = useTheme();
	return (
		<View>
			{points.map(({ key, title, text, action }, i) => (
				<View
					key={key}
					style={{
						gap: space[1],
						paddingTop: i === 0 ? 0 : space[3],
						paddingBottom: space[3],
						borderTopWidth: i === 0 ? 0 : HAIRLINE,
						borderTopColor: color.line,
					}}
				>
					<Text weight="semibold">{title}</Text>
					{text ? <Text tone="fg2">{text}</Text> : null}
					{action ? (
						// The words line up with the ones above them.
						<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
							{action}
						</View>
					) : null}
				</View>
			))}
		</View>
	);
}
