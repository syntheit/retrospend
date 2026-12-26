import { useTranslations } from "use-intl";
import { Button } from "@/ui/Button";
import type { EnableStep } from "./types";

/**
 * The step before this one, for the footer's Back and Android's alike. None on
 * the first step, the last, or after a final refusal.
 */
export function backOf(
	step: EnableStep,
	{
		final,
		go,
		onBackToPassword,
	}: {
		final: boolean;
		go: (to: EnableStep) => void;
		onBackToPassword: () => void;
	},
): (() => void) | undefined {
	if (final) return undefined;
	const to = {
		what: undefined,
		password: () => go("what"),
		methods: onBackToPassword,
		saveKey: () => go("methods"),
		confirmKey: () => go("saveKey"),
		confirmYou: () => go("methods"),
		done: undefined,
	} satisfies Record<EnableStep, (() => void) | undefined>;
	return to[step];
}

/**
 * The sheet's pinned footer for each step: the way back or out on the left,
 * the one primary action on the right. A final refusal leaves only Close. The
 * primary waits for `ready` and shows its working label while `busy`.
 */
export function EnableFooter({
	step,
	final,
	busy,
	ready,
	continues,
	go,
	onClose,
	onBackToPassword,
	onMakeKeys,
	onConfirmGroups,
	onCheckGroups,
	onSubmit,
	onFinish,
}: {
	step: EnableStep;
	final: boolean;
	busy: boolean;
	ready: boolean;
	/** Sealing comes next, so the last button says so. */
	continues: boolean;
	go: (to: EnableStep) => void;
	onClose: () => void;
	onBackToPassword: () => void;
	onMakeKeys: () => void;
	onConfirmGroups: () => void;
	onCheckGroups: () => void;
	onSubmit: () => void;
	onFinish: () => void;
}) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const primary = (label: string, onPress: () => void, working?: string) => (
		<Button
			busy={busy}
			disabled={busy || !ready}
			label={busy && working ? working : label}
			onPress={onPress}
			variant="filled"
		/>
	);
	const secondary = (label: string, onPress: () => void) => (
		<Button disabled={busy} label={label} onPress={onPress} variant="text" />
	);
	const back = backOf(step, { final, go, onBackToPassword });
	const backButton = back ? secondary(t("enable.back"), back) : null;

	if (final) return secondary(tc("close"), onClose);
	switch (step) {
		case "what":
			return (
				<>
					{secondary(tc("cancel"), onClose)}
					{primary(t("enable.what.continue"), () => go("password"))}
				</>
			);
		case "password":
			return (
				<>
					{backButton}
					{primary(
						t("enable.newPassword.continue"),
						onMakeKeys,
						t("enable.making"),
					)}
				</>
			);
		case "methods":
			return (
				<>
					{backButton}
					{primary(t("enable.methods.continue"), () => go("confirmYou"))}
				</>
			);
		case "saveKey":
			return (
				<>
					{backButton}
					{primary(t("recoveryKey.saved"), onConfirmGroups)}
				</>
			);
		case "confirmKey":
			return (
				<>
					{backButton}
					{primary(t("enable.methods.continue"), onCheckGroups)}
				</>
			);
		case "confirmYou":
			return (
				<>
					{backButton}
					{primary(t("enable.confirmYou.continue"), onSubmit, tc("saving"))}
				</>
			);
		case "done":
			return primary(
				continues ? t("enable.what.continue") : tc("done"),
				onFinish,
			);
	}
}
