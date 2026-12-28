import type { ReactNode } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { SkeletonRows } from "@/ui/Skeleton";
import { TextAction } from "@/ui/TextAction";
import { StepError } from "./EnableSteps";
import { ConfirmKeyStep, SaveKeyStep } from "./KeySteps";
import {
	FeaturesStep,
	NewPasswordsStep,
	OnePasswordStep,
	setupReady,
	WhatStep,
} from "./SetupSteps";
import type { SetupStep } from "./useSetup";
import type { TurnOn } from "./useTurnOn";

/** Where Back leads; the first screen has none. */
const BACK: Record<SetupStep, SetupStep | null> = {
	what: null,
	features: "what",
	saveKey: "what",
	confirmKey: "saveKey",
	password: "confirmKey",
};

export const TITLES = {
	what: "enable.what.title",
	features: "locked.title",
	saveKey: "recoveryKey.saveTitle",
	confirmKey: "recoveryKey.confirmTitle",
	password: "enable.newPassword.title",
} as const satisfies Record<SetupStep, string>;

/** Which screen shows before the run: a step of the setup, or the one password of a phone that has the keys. */
export function screenOf({ way, setup }: TurnOn): SetupStep | "onePassword" {
	const { step } = setup.state;
	if (way === "setup" || step === "features") return step;
	return way === "again" && step === "what" ? "what" : "onePassword";
}

/** What the sheet shows before the turn-on runs. `report`: the way to send feedback, for a failure nobody can act on. */
export function ConfirmBody({
	on,
	onMakeKey,
	onFocusAt,
	report,
}: {
	on: TurnOn;
	onMakeKey?: () => void;
	onFocusAt: (y: number) => void;
	report: ReactNode;
}) {
	const t = useTranslations("protection");
	const { space } = useTheme();
	const { way, setup, pw } = on;
	const { state } = setup;
	if (way === null) return <SkeletonRows />;
	if (on.final !== null) return <StepError text={on.final} />;
	switch (screenOf(on)) {
		case "what":
			return (
				<WhatStep
					blocker={on.blocker}
					email={on.email}
					isForeign={on.isForeign}
					isNew={way === "setup"}
					onFeatures={() => setup.go("features")}
				/>
			);
		case "features":
			return <FeaturesStep />;
		case "saveKey":
			return state.keyText ? (
				<SaveKeyStep
					body={t(`recoveryKey.use.${on.email}`)}
					keyText={state.keyText}
					onCopy={setup.copy}
					onSave={setup.saveFile}
				/>
			) : null;
		case "confirmKey":
			return state.pair ? (
				<ConfirmKeyStep
					groups={state.pair}
					onType={setup.typeGroup}
					typed={state.typed}
					wrong={state.wrong}
				/>
			) : null;
		case "password":
			return (
				<NewPasswordsStep
					isFixed={setup.isFixed}
					onChoose={setup.mayBeStored ? undefined : on.chooseAnother}
					onFocusAt={onFocusAt}
					onSubmit={on.turnOn}
					onType={setup.type}
					state={state}
					twoFactor={on.twoFactor}
				/>
			);
		case "onePassword":
			return (
				<OnePasswordStep
					body={way === "finish" ? t("enable.finish.body") : undefined}
					disabled={pw.busy}
					isNew={way === "finish"}
					onSubmit={on.turnOn}
					onType={pw.type}
					value={pw.password}
				>
					{onMakeKey ? (
						// For a recovery key that was lost before protection is on.
						<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
							<TextAction
								disabled={pw.busy}
								label={t("row.makeNewKey")}
								onPress={onMakeKey}
							/>
						</View>
					) : null}
					{pw.failed ? report : null}
				</OnePasswordStep>
			);
	}
}

/** The way back or out, and the one main action. */
export function ConfirmFooter({ on }: { on: TurnOn }) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const { way, setup, pw } = on;
	const { state } = setup;
	const isBusy = state.busy || pw.busy;
	const quiet = (label: string, onPress: () => void) => (
		<Button disabled={isBusy} label={label} onPress={onPress} variant="text" />
	);
	const main = (label: string, onPress: () => void, ready = true) => (
		<Button
			busy={isBusy}
			disabled={isBusy || !ready}
			label={label}
			onPress={onPress}
			variant="filled"
		/>
	);
	if (way === null) return quiet(tc("cancel"), on.close);
	if (on.final !== null) return quiet(tc("close"), on.close);
	const screen = screenOf(on);
	if (screen === "what") {
		if (on.blocker) return quiet(tc("close"), on.askToClose);
		return (
			<>
				{quiet(tc("cancel"), on.askToClose)}
				{main(t("enable.what.continue"), () =>
					way === "setup" ? void on.start() : setup.go("password"),
				)}
			</>
		);
	}
	const working = isBusy ? t("enable.working") : t("turnOn.confirm");
	if (screen === "onePassword")
		return (
			<>
				{way === "again"
					? quiet(t("enable.back"), () => setup.go("what"))
					: quiet(tc("cancel"), on.close)}
				{main(working, on.turnOn, pw.password !== "")}
			</>
		);
	const to = BACK[screen];
	const back = to ? quiet(t("enable.back"), () => setup.go(to)) : null;
	switch (screen) {
		case "features":
			return back;
		case "saveKey":
			return (
				<>
					{back}
					{main(t("recoveryKey.saved"), () => void setup.confirmGroups())}
				</>
			);
		case "confirmKey":
			return (
				<>
					{back}
					{main(
						t("enable.what.continue"),
						setup.checkGroups,
						state.typed.every((group) => group !== ""),
					)}
				</>
			);
		case "password":
			return (
				<>
					{back}
					{main(
						on.asksAgain && !isBusy ? tc("retry") : working,
						on.turnOn,
						setupReady(state, on.twoFactor),
					)}
				</>
			);
	}
}
