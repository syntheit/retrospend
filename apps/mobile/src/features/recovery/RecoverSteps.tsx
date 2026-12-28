import {
	cleanGroup,
	GROUP_COUNT,
	GROUP_LENGTH,
	type RecoverAction,
	type RecoverState,
} from "@retrospend/crypto/client";
import { useRef } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Text } from "@/ui/Text";
import { TextField, type TextInputHandle } from "@/ui/TextField";
import { PasswordStep } from "../settings/protection/EnableSteps";
import {
	emptyCells,
	useKeyColumns,
} from "../settings/protection/RecoveryKeyGrid";

const INDEXES = Array.from({ length: GROUP_COUNT }, (_, i) => i);
/** The fields in the rows the key is shown in. */
const rowsOf = (columns: number) =>
	Array.from({ length: Math.ceil(GROUP_COUNT / columns) }, (_, r) =>
		INDEXES.slice(r * columns, (r + 1) * columns),
	);

/**
 * Whether a change to a group's text is a paste or an autofill rather than a
 * key press: it adds more than one character at once, or carries the hyphens
 * or spaces of a whole key. A field must not cap its length for this to work
 * (the system cuts a paste to the cap), so the reducer's `cleanGroup` does.
 */
export function isPaste(was: string, now: string): boolean {
	return now.length - was.length > 1 || /[\s-]/.test(now);
}

/** The group that takes focus after one is typed into: the next, once this one is full. */
export function focusAfterTyping(index: number, text: string): number | null {
	return cleanGroup(text).length >= GROUP_LENGTH && index < GROUP_COUNT - 1
		? index + 1
		: null;
}

/** The group that takes focus after a key: the one before, on Backspace in an empty group. */
export function focusAfterKey(
	index: number,
	key: string,
	group: string,
): number | null {
	return key === "Backspace" && group === "" && index > 0 ? index - 1 : null;
}

/** R3: the key in nine fields, or pasted whole into any of them. */
export function EnterKeyStep({
	state,
	dispatch,
	locked,
}: {
	state: RecoverState;
	dispatch: (action: RecoverAction) => void;
	locked: boolean;
}) {
	const t = useTranslations("protection.recover");
	const group = useTranslations("protection.recoveryKey");
	const { space } = useTheme();
	const columns = useKeyColumns();
	const inputs = useRef<(TextInputHandle | null)[]>([]);
	return (
		<View style={{ gap: space[4] }}>
			<Text tone="fg2">{t("enterBody")}</Text>
			<View style={{ gap: space[2] }}>
				{rowsOf(columns).map((row) => (
					<View key={row[0]} style={{ flexDirection: "row", gap: space[2] }}>
						{row.map((index) => (
							<View key={index} style={{ flex: 1 }}>
								<TextField
									autoComplete="off"
									disabled={locked}
									hideLabel
									inputRef={(node) => {
										inputs.current[index] = node;
									}}
									label={group("group", { number: index + 1 })}
									onChangeText={(text) => {
										const was = state.groups[index] ?? "";
										if (isPaste(was, text))
											return dispatch({ type: "paste", from: index, text });
										dispatch({ type: "group", index, value: text });
										// A full group moves on to the next one.
										const next = focusAfterTyping(index, text);
										if (next !== null) inputs.current[next]?.focus();
									}}
									onKeyPress={(key) => {
										const back = focusAfterKey(
											index,
											key,
											state.groups[index] ?? "",
										);
										if (back !== null) inputs.current[back]?.focus();
									}}
									onSubmitEditing={() => inputs.current[index + 1]?.focus()}
									placeholder={group("group", { number: index + 1 })}
									returnKeyType={index < GROUP_COUNT - 1 ? "next" : "done"}
									secret
									value={state.groups[index] ?? ""}
								/>
							</View>
						))}
						{emptyCells(row, columns)}
					</View>
				))}
			</View>
		</View>
	);
}

/** R4: the new password, twice, with the rules. Only this phone ever sees it. */
export function NewPasswordStep({
	state,
	dispatch,
	locked,
}: {
	state: RecoverState;
	dispatch: (action: RecoverAction) => void;
	locked: boolean;
}) {
	const t = useTranslations("protection.recover");
	return (
		<PasswordStep
			body={t("newPasswordBody")}
			confirm={state.confirm}
			disabled={locked}
			next={state.password}
			onConfirm={(value) => dispatch({ type: "text", field: "confirm", value })}
			onNext={(value) => dispatch({ type: "text", field: "password", value })}
		/>
	);
}
