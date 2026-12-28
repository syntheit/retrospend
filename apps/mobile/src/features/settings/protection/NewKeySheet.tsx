import {
	groupMismatch,
	groupsConfirmed,
	type KeyDraft,
	NEW_KEY_INITIAL_STATE,
	type NewKeyCallbacks,
	newKeyFieldsLocked,
	newKeyReducer,
	newKeyView,
	pickConfirmGroups,
	randomBelow,
	recoveryFailureOf,
} from "@retrospend/crypto/client";
import { useReducer, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { getPrimitives } from "@/crypto/native";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { ToastProvider } from "@/ui/Toast";
import { ConfirmKeyStep, SaveKeyStep } from "./KeySteps";
import { Points } from "./Points";
import { useEnableLifecycle } from "./useEnableLifecycle";
import { useKeyActions } from "./useKeyActions";

export type NewKeySheetProps = NewKeyCallbacks & {
	visible: boolean;
	onClose: () => void;
	/** The account's email, written into the saved key file. */
	account: string;
	/** The new key was saved and read back. */
	onDone?: () => void;
	/** Tests only: the choice of which two groups to ask for. */
	random?: (below: number) => number;
};

/** The default draw: the primitives' random bytes, unbiased (randomBelow). */
async function drawWith(): Promise<(below: number) => number> {
	const p = await getPrimitives();
	return (below) => randomBelow(p, below);
}

/**
 * Make new key (R1 and R2 behind the current password), one sheet with steps.
 * It knows nothing of the server: the caller makes the key and saves it. The
 * old key stops working only when `save` resolves; every exit wipes the draft.
 * It ends on what to do with the old key.
 */
export function NewKeySheet(props: NewKeySheetProps) {
	// The shared views name their words as catalog keys from the root.
	const t = useTranslations() as (
		key: string,
		values?: Record<string, string | number>,
	) => string;
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.signIn");
	const { space } = useTheme();
	const body = useSheetBodySize();
	const [state, dispatch] = useReducer(newKeyReducer, NEW_KEY_INITIAL_STATE);
	const [actionError, setActionError] = useState<string | null>(null);
	/** Once the new key counts: the name of its file, null for a key that was not saved to one. */
	const [end, setEnd] = useState<{ fileName: string | null } | null>(null);
	const fileName = useRef<string | null>(null);
	const view = newKeyView(state);
	// Moves when the sheet closes, so a copy or save started before is stale.
	const session = useRef(0);
	const life = useEnableLifecycle<KeyDraft>({
		open: props.visible,
		reset: () => {
			session.current += 1;
			dispatch({ type: "reset" });
			setActionError(null);
			setEnd(null);
			fileName.current = null;
		},
	});
	const keyActions = useKeyActions({
		keyText: state.keyText === "" ? null : state.keyText,
		account: props.account,
		setError: setActionError,
		session,
		onFile: (name) => {
			fileName.current = name;
		},
	});

	function close() {
		// Not while a job runs: a save is not cut off by a swipe or Android's back.
		if (!life.canClose()) return;
		life.closed();
		props.onClose();
	}
	function fail(error: unknown) {
		const code = recoveryFailureOf(error);
		// A key made for keys that have since changed is stale.
		if (code === "keysChanged") life.drop();
		dispatch({ type: "failed", code });
	}
	async function advance() {
		if (life.running || view.primaryDisabled) return;
		// What was said of copying or saving the key is of the step being left.
		setActionError(null);
		switch (state.step) {
			case "password": {
				dispatch({ type: "busy" });
				const outcome = await life.makeDraft(() =>
					props.makeKey(state.current),
				);
				if (outcome.status === "done")
					dispatch({ type: "keyMade", keyText: outcome.value.keyText });
				else if (outcome.status === "failed") fail(outcome.error);
				return;
			}
			case "saveKey": {
				// Back from the confirm step draws two new groups (K0 decision 1).
				const draw = props.random ?? (await drawWith());
				dispatch({
					type: "savedIt",
					groups: pickConfirmGroups(draw, state.groups ?? undefined),
				});
				return;
			}
			case "confirmKey": {
				const draft = life.draft;
				if (!groupsConfirmed(state)) return;
				if (!draft) return dispatch({ type: "failed", code: "failed" });
				dispatch({ type: "busy" });
				const outcome = await life.run(() => props.save(draft));
				if (outcome.status === "done") {
					// Nothing here needs the key again.
					life.drop();
					setEnd({ fileName: fileName.current });
					dispatch({ type: "reset" });
					props.onDone?.();
				} else if (outcome.status === "failed") fail(outcome.error);
			}
		}
	}
	function leave() {
		if (view.left !== "back") return close();
		// Back from the key to the password makes the key stale.
		if (state.step === "saveKey") {
			life.drop();
			fileName.current = null;
		}
		setActionError(null);
		dispatch({ type: "back" });
	}

	const failure = state.error
		? t(`protection.recover.errors.${state.error}`)
		: null;
	const locked = newKeyFieldsLocked(state);
	const working =
		state.step === "password"
			? t("protection.newKey.making")
			: t("protection.newKey.saving");
	const footer = end ? (
		<Button label={tc("done")} onPress={close} variant="filled" />
	) : (
		<>
			<Button
				disabled={state.busy}
				label={
					view.left === "back"
						? t("protection.enable.back")
						: view.left === "close"
							? tc("close")
							: tc("cancel")
				}
				onPress={leave}
				variant="text"
			/>
			{view.primary ? (
				<Button
					busy={state.busy}
					disabled={state.busy || view.primaryDisabled}
					label={state.busy ? working : t(view.primary)}
					onPress={() => void advance()}
					variant="filled"
				/>
			) : null}
		</>
	);

	return (
		<Sheet
			detents={["large"]}
			footer={footer}
			footerApart={false}
			locked={state.busy}
			note={failure ?? actionError}
			noteTone="danger"
			onClose={close}
			systemBack={view.left === "back" ? leave : undefined}
			title={end ? t("protection.toast.newKeySaved") : t(view.title)}
			visible={props.visible}
		>
			{/* The app's own toast is under this sheet, so what a step says shows in here. */}
			<ToastProvider inSheet>
				<ScrollView
					contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
					keyboardShouldPersistTaps="handled"
					style={body}
				>
					{end ? (
						<Points
							points={[
								{
									key: "old",
									title: t("protection.newKey.oldTitle"),
									text: t("protection.turnOn.deleteOldKey"),
								},
								...(end.fileName
									? [
											{
												key: "file",
												title: t("protection.newKey.fileTitle"),
												text: end.fileName,
											},
										]
									: []),
							]}
						/>
					) : null}
					{state.step === "password" && !end ? (
						<View style={{ gap: space[4] }}>
							<Text tone="fg2">{t("protection.newKey.body")}</Text>
							<TextField
								autoComplete="current-password"
								disabled={locked}
								label={ts("password")}
								onChangeText={(value) => dispatch({ type: "password", value })}
								onSubmitEditing={() => void advance()}
								returnKeyType="go"
								secure
								value={state.current}
							/>
						</View>
					) : null}
					{state.step === "saveKey" ? (
						<SaveKeyStep
							keyText={state.keyText}
							onCopy={keyActions.copy}
							onSave={keyActions.save}
						/>
					) : null}
					{state.step === "confirmKey" && state.groups ? (
						<View style={{ gap: space[4] }}>
							<ConfirmKeyStep
								groups={state.groups}
								onType={(index, value) =>
									dispatch({ type: "group", index, value })
								}
								typed={state.typed}
								wrong={[groupMismatch(state, 0), groupMismatch(state, 1)]}
							/>
						</View>
					) : null}
				</ScrollView>
			</ToastProvider>
		</Sheet>
	);
}
