import {
	PASSWORD_CHECKS,
	PASSWORD_MIN_LENGTH,
	PROTECTED_PASSWORD_MIN_LENGTH,
	passwordChecks,
} from "@retrospend/api-contract";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Glyph } from "@/ui/Glyph";
import { Text } from "@/ui/Text";

/**
 * The new password's rules as checks that light up while typing. The words are
 * Change password's. `keyed` is for the password of an account with keys, or
 * about to have them, which is longer.
 */
export function PasswordRules({
	value,
	keyed = false,
}: {
	value: string;
	keyed?: boolean;
}) {
	const t = useTranslations("mobile.settings.security.password");
	const { color, space, type } = useTheme();
	const min = keyed ? PROTECTED_PASSWORD_MIN_LENGTH : PASSWORD_MIN_LENGTH;
	const checks = passwordChecks(value, min);
	return (
		<View accessibilityLabel={t("rules")} style={{ gap: space[2] }}>
			{PASSWORD_CHECKS.map((c) => (
				<View
					accessibilityLabel={`${t(`check.${c}`, { min })}, ${checks[c] ? t("met") : t("notMet")}`}
					accessible
					key={c}
					style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}
				>
					<View style={{ opacity: checks[c] ? 1 : 0 }}>
						<Glyph color={color.fg} name="Check" size={type.small.size} />
					</View>
					<Text tone={checks[c] ? "fg" : "fg3"} variant="small">
						{t(`check.${c}`, { min })}
					</Text>
				</View>
			))}
		</View>
	);
}
