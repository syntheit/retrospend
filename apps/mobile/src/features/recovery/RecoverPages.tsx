import { protectedPasswordMeetsRules } from "@retrospend/api-contract";
import {
	asKeyFlowError,
	endsRecoveryHandle,
	keyComplete,
	passwordsAlike,
	type RecoveryCallbacks,
	type RecoveryHandle,
	recoverFieldsLocked,
	recoverInitialState,
	recoverKeyText,
	recoverReducer,
	recoverView,
	recoveryFailureFor,
} from "@retrospend/crypto/client";
import { Stack } from "expo-router";
import { usePreventRemove } from "expo-router/react-navigation";
import { type ReactNode, useReducer } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSecretCover } from "@/protection/useSecretCover";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Text } from "@/ui/Text";
import { StepError } from "../settings/protection/EnableSteps";
import { useEnableLifecycle } from "../settings/protection/useEnableLifecycle";
import { EnterKeyStep, NewPasswordStep } from "./RecoverSteps";

export type RecoverPagesProps = RecoveryCallbacks & {
	/** Back from the key. */
	onBack: () => void;
	/**
	 * The new password is set (`set`), or the link was found spent after a
	 * commit that got no answer (`linkSpent`): the caller signs in with it, and
	 * nothing of it stays here. It is also called for one that finished after
	 * the pages were left, because the password is set either way.
	 */
	onDone: (result: "set" | "linkSpent", password: string) => void;
	/** Under the key: another way, where there is one. */
	otherWay?: ReactNode;
};

/**
 * Use your recovery key and Choose a new password (R3 and R4), two pages after
 * the code. They know nothing of the server: the caller proves the key and
 * commits the password. The key is proven before the new password is asked
 * for; every exit (Back, leaving the screen, a failure that ends the proof)
 * wipes what the proof opened.
 */
export function RecoverPages(props: RecoverPagesProps) {
	// The shared views name their words as catalog keys from the root.
	const t = useTranslations() as (
		key: string,
		values?: Record<string, string | number>,
	) => string;
	const { space } = useTheme();
	useSecretCover(true);
	const [state, dispatch] = useReducer(
		recoverReducer,
		null,
		recoverInitialState,
	);
	const rulesMet = protectedPasswordMeetsRules(state.password);
	const view = recoverView(state, { rulesMet });
	const life = useEnableLifecycle<RecoveryHandle>({
		open: true,
		reset: () => dispatch({ type: "reset" }),
	});

	// Nor by the header's Back, a swipe or Android's Back: the password would be
	// set, and the phone signed in, for somebody who left.
	usePreventRemove(state.busy, () => undefined);

	/** Not while a job runs: a proof or a commit is not cut off. */
	function back() {
		if (!life.canClose()) return;
		const { step } = state;
		// What the proof opened goes, and all that was typed.
		life.closed();
		if (step === "enter") props.onBack();
	}
	function fail(error: unknown) {
		const flow = asKeyFlowError(error).code;
		if (endsRecoveryHandle(flow)) life.drop();
		dispatch({ type: "failed", code: recoveryFailureFor(flow) });
	}
	async function advance() {
		if (life.running || view.primaryDisabled) return;
		if (state.step === "enter") {
			if (!keyComplete(state)) return;
			dispatch({ type: "busy" });
			const outcome = await life.makeDraft(() =>
				props.begin(recoverKeyText(state)),
			);
			if (outcome.status === "done") dispatch({ type: "proven" });
			else if (outcome.status === "failed") fail(outcome.error);
			return;
		}
		const handle = life.draft;
		if (!(rulesMet && passwordsAlike(state))) return;
		if (!handle) return dispatch({ type: "failed", code: "failed" });
		dispatch({ type: "busy" });
		const { password } = state;
		const outcome = await life.run(() => props.finish(handle, { password }));
		if (outcome.status === "done") props.onDone(outcome.value, password);
		// The pages were left while the commit ran: the password is set all the same.
		else if (outcome.status === "late" && outcome.value)
			props.onDone(outcome.value, password);
		else if (outcome.status === "failed") fail(outcome.error);
	}

	const error = state.error
		? t(`protection.recover.errors.${state.error}`)
		: null;
	const locked = recoverFieldsLocked(state);
	const working =
		state.step === "enter"
			? t("protection.recover.checking")
			: t("protection.recover.saving");
	return (
		<View style={{ gap: space[4] }}>
			{/* The system's large title is one line, and cuts these words. */}
			<Stack.Screen options={{ title: "", headerLargeTitle: false }} />
			<Text accessibilityRole="header" variant="title">
				{t(view.title)}
			</Text>
			{state.step === "enter" ? (
				<EnterKeyStep dispatch={dispatch} locked={locked} state={state} />
			) : (
				<NewPasswordStep dispatch={dispatch} locked={locked} state={state} />
			)}
			<StepError text={error} />
			{view.primary ? (
				<Button
					busy={state.busy}
					disabled={state.busy || view.primaryDisabled}
					label={
						state.busy
							? working
							: state.step === "password"
								? t("protection.recover.saveAndSignIn")
								: t(view.primary)
					}
					onPress={() => void advance()}
				/>
			) : null}
			{state.step === "enter" ? props.otherWay : null}
			<Button
				disabled={state.busy}
				label={t("mobile.common.back")}
				onPress={back}
				variant="text"
			/>
		</View>
	);
}
