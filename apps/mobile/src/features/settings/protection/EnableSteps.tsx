import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Text } from "@/ui/Text";
import { FieldError, TextField } from "@/ui/TextField";
import { PasswordRules } from "../security/PasswordRules";

/** Shown on a page, or in place of a step that cannot go on, when something went wrong; read out at once. */
export function StepError({ text }: { text: string | null }) {
	return text ? (
		<Text
			accessibilityLiveRegion="polite"
			accessibilityRole="alert"
			tone="danger"
		>
			{text}
		</Text>
	) : null;
}

/** Whether a new password can go on: it meets the rules and is typed twice alike. */
export function passwordStepReady(next: string, confirm: string): boolean {
	return protectedPasswordMeetsRules(next) && next === confirm;
}

/** The new password after a recovery, with its rules, typed twice. */
export function PasswordStep({
	next,
	confirm,
	onNext,
	onConfirm,
	disabled,
	body,
}: {
	next: string;
	confirm: string;
	onNext: (value: string) => void;
	onConfirm: (value: string) => void;
	disabled: boolean;
	body: string;
}) {
	const t = useTranslations("protection.enable.newPassword");
	const tp = useTranslations("mobile.settings.security.password");
	const { space } = useTheme();
	const differs = confirm !== "" && confirm !== next;
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{body}</Text>
			<TextField
				autoComplete="new-password"
				disabled={disabled}
				label={tp("new")}
				onChangeText={onNext}
				secure
				value={next}
			/>
			<PasswordRules keyed value={next} />
			<TextField
				autoComplete="new-password"
				disabled={disabled}
				invalid={differs}
				label={t("again")}
				onChangeText={onConfirm}
				secure
				value={confirm}
			/>
			{differs ? <FieldError>{tp("mismatch")}</FieldError> : null}
		</View>
	);
}
