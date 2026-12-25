import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Text } from "@/ui/Text";

/**
 * What the sign-in screen and every password prompt say when the server calls
 * the account one that still signs in with the typed password. Nothing was
 * sent. It has no button and no link to the web page on purpose: the server
 * may be lying, and that page is the server's.
 */
export function NotReadyNotice() {
	const t = useTranslations("mobile.signIn.notReady");
	const { space } = useTheme();
	return (
		<View
			accessibilityLiveRegion="polite"
			accessibilityRole="alert"
			style={{ gap: space[2] }}
		>
			<Text weight="semibold">{t("title")}</Text>
			<Text tone="fg2">{t("body")}</Text>
			<Text tone="fg2">{t("warning")}</Text>
		</View>
	);
}
