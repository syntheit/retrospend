// Whether a protected account's rows may be incomplete, and the line that says
// so. Its own module, so a screen that shows the line loads nothing else.
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useLifecycle } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Text } from "@/ui/Text";

/** Whether records may be missing from what the screens show and export. */
export function usePartial(): boolean {
	const lifecycle = useLifecycle();
	const [partial, setPartial] = useState(false);
	useEffect(() => {
		if (!lifecycle?.isPartial) return setPartial(false);
		const ask = lifecycle.isPartial;
		let gone = false;
		const read = () => {
			ask()
				.then((is) => {
					if (!gone) setPartial(is);
				})
				// The last answer stays: an unread store is not a whole one.
				.catch(() => undefined);
		};
		read();
		const stop = lifecycle.subscribe(read);
		return () => {
			gone = true;
			stop();
		};
	}, [lifecycle]);
	return partial;
}

/** `flush`: the page around it already keeps the gutter. */
export function PartialNote({ flush }: { flush?: boolean }) {
	const t = useTranslations("protection.issues");
	const { space } = useTheme();
	if (!usePartial()) return null;
	return (
		<View
			style={{
				paddingHorizontal: flush ? 0 : space[4],
				paddingVertical: space[2],
			}}
		>
			<Text accessibilityRole="alert" tone="attention">
				{t("partial")}
			</Text>
		</View>
	);
}
