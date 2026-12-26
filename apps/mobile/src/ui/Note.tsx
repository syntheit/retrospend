import type { ReactNode } from "react";
import { Text } from "./Text";

/** One plain sentence in a sheet, an attention note when it needs the person, or an error in danger. */
export function Note({
	children,
	tone = "plain",
}: {
	children: ReactNode;
	tone?: "plain" | "attention" | "danger";
}) {
	return (
		<Text
			accessibilityRole={tone === "plain" ? undefined : "alert"}
			tone={tone === "plain" ? "fg2" : tone}
		>
			{children}
		</Text>
	);
}
