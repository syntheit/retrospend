import { Stack } from "expo-router";
import { useTranslations } from "use-intl";
import { UnlockScreen } from "@/features/protection/UnlockScreen";
import { HEADER_TITLE_FACE, LARGE_TITLE } from "@/layout/pushedHeader";

/** Unlock: the whole app while a protected account's keys are not on this phone. */
export default function UnlockRoute() {
	const t = useTranslations("protection.unlock");
	return (
		<>
			<Stack.Screen
				options={{
					headerShown: true,
					headerLargeTitle: LARGE_TITLE,
					headerShadowVisible: false,
					...HEADER_TITLE_FACE,
					title: t("title"),
				}}
			/>
			<UnlockScreen />
		</>
	);
}
