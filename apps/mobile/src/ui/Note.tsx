import type { ReactNode } from "react";
import { Text } from "./Text";

/** One plain sentence in a sheet, or an attention note when it needs the person. */
export function Note({
	children,
	tone = "plain",
}: {
	children: ReactNode;
	tone?: "plain" | "attention";
}) {
	return (
		<Text
			accessibilityRole={tone === "attention" ? "alert" : undefined}
			tone={tone === "attention" ? "attention" : "fg2"}
		>
			{children}
		</Text>
	);
}
