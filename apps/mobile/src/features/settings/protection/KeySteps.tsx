import { groupMatches, recoveryKeyGroups } from "@retrospend/crypto/client";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Text } from "@/ui/Text";
import { FieldError, TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { RecoveryKeyGrid } from "./RecoveryKeyGrid";

/**
 * R1: the key to write down, with Copy and the platform's way to save a file.
 * Each answers what to say once it is done. The toast is the one of the sheet
 * this step is in: a sheet covers the app's own.
 */
export function SaveKeyStep({
	body,
	keyText,
	onCopy,
	onSave,
}: {
	/** What the key is for, where more is known than that nobody else can open the data. */
	body?: string;
	keyText: string;
	onCopy: () => Promise<string | null>;
	onSave: () => Promise<string | null>;
}) {
	const t = useTranslations("protection.recoveryKey");
	const { space } = useTheme();
	const toast = useToast();
	const say = async (done: Promise<string | null>) => {
		const message = await done;
		if (message) toast.show({ message });
	};
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{body ?? t("saveBody")}</Text>
			<RecoveryKeyGrid keyText={keyText} />
			<View style={{ flexDirection: "row", gap: space[2] }}>
				<Button
					label={t("copy")}
					onPress={() => void say(onCopy())}
					size="small"
					touchTarget
					variant="outlined"
				/>
				<Button
					label={t(Platform.OS === "ios" ? "saveFiles" : "saveDevice")}
					onPress={() => void say(onSave())}
					size="small"
					touchTarget
					variant="outlined"
				/>
			</View>
		</View>
	);
}

/** The two groups R2 asks for, as the numbers the person sees (counted from 1). */
export function confirmNumbers(groups: readonly [number, number]) {
	return { first: groups[0] + 1, second: groups[1] + 1 };
}

/** Whether both typed groups are the key's groups, read the way the key is. */
export function confirmMatches(
	keyText: string,
	groups: readonly [number, number],
	typed: readonly [string, string],
): [boolean, boolean] {
	const all = recoveryKeyGroups(keyText);
	return [
		groupMatches(typed[0], all[groups[0]] ?? ""),
		groupMatches(typed[1], all[groups[1]] ?? ""),
	];
}

/** R2: retype two groups to prove the key was written down. */
export function ConfirmKeyStep({
	groups,
	typed,
	onType,
	wrong,
}: {
	groups: readonly [number, number];
	typed: readonly [string, string];
	onType: (index: 0 | 1, value: string) => void;
	/** Which fields the last try found wrong. */
	wrong: readonly [boolean, boolean];
}) {
	const t = useTranslations("protection.recoveryKey");
	const { space } = useTheme();
	const numbers = confirmNumbers(groups);
	const field = (index: 0 | 1, number: number) => (
		<View key={number} style={{ gap: space[1] }}>
			<TextField
				autoCapitalize="none"
				invalid={wrong[index]}
				label={t("group", { number })}
				maxLength={12}
				onChangeText={(value) => onType(index, value)}
				secret
				value={typed[index]}
			/>
			{wrong[index] ? <FieldError>{t("mismatch")}</FieldError> : null}
		</View>
	);
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{t("confirmBody", numbers)}</Text>
			{field(0, numbers.first)}
			{field(1, numbers.second)}
		</View>
	);
}
