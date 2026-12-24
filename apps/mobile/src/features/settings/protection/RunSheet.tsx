import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { SheetBody } from "@/features/write/parts";
import { keyHolderFor } from "@/protection/key-holder";
import type { ProtectionLifecycle } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { ChangeList } from "@/ui/ChangeList";
import { Sheet } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { StepError } from "./EnableSteps";
import { RunSteps } from "./RunSteps";
import { protectionRun, type Run } from "./run";

const line = (label: string) => ({ key: label, label, value: "" });

/** The one action of each refusal: try the run again, make a key, or close. */
const ACTION = {
	unsent_changes: "retry",
	offline: "retry",
	changed: "retry",
	figures_differ: "retry",
	no_recovery_key: "key",
	app_update: "close",
	failed: "retry",
} as const;

/** O1 asks for the password; opening the keys with it checks it. */
function usePasswordCheck() {
	const t = useTranslations("protection");
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	async function check(): Promise<boolean> {
		if (busy || !api || !baseUrl || !me) return false;
		setBusy(true);
		setError(null);
		try {
			await keyHolderFor({ baseUrl, userId: me.id }).unlock(
				password,
				api.protection,
			);
			setPassword("");
			return true;
		} catch (failure) {
			setError(t(`errors.${enableFailureFor(asKeyFlowError(failure).code)}`));
			return false;
		} finally {
			setBusy(false);
		}
	}
	const type = (text: string) => {
		setPassword(text);
		setError(null);
	};
	const clear = () => type("");
	return { password, type, clear, busy, error, check };
}

/**
 * Turning protection on or off: what will happen and one confirm, the
 * progress (it cannot be swiped away, only stopped before the switch), then
 * how it ended. Turning off ends in a toast with no Undo.
 */
export function RunSheet({
	lifecycle,
	onMakeKey,
}: {
	lifecycle: ProtectionLifecycle;
	/** The way to a recovery key, for the refusal that asks for one. */
	onMakeKey?: () => void;
}) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.signIn");
	const { space } = useTheme();
	const toast = useToast();
	const run = useSyncExternalStore(protectionRun.subscribe, protectionRun.get);
	const pw = usePasswordCheck();
	const offDone =
		run?.phase === "done" && run.direction === "off" && run.result.ok;
	useEffect(() => {
		if (!offDone) return;
		toast.show({ message: t("turnOff.done") });
		protectionRun.close();
	}, [offDone, t, toast]);
	if (!run || offDone) return null;

	const on = run.direction === "on";
	const close = () => {
		pw.clear();
		protectionRun.close();
	};
	const start = () => void protectionRun.start(lifecycle, run.direction);
	const confirm = async () => {
		if (on || (await pw.check())) start();
	};

	function title(current: Run) {
		if (current.phase === "running")
			return on ? t("turnOn.running") : t("turnOff.running");
		return on ? t("turnOn.title") : t("turnOff.title");
	}

	function body(current: Run) {
		if (current.phase === "running")
			return (
				<RunSteps direction={current.direction} progress={current.progress} />
			);
		if (current.phase === "done") {
			const { result } = current;
			return (
				<Text accessibilityRole="alert">
					{result.ok
						? t("turnOn.done")
						: current.stopped
							? t(on ? "run.stoppedOn" : "run.stoppedOff")
							: t(`reason.${result.reason}`)}
				</Text>
			);
		}
		return on ? (
			<ChangeList
				changes={[
					line(t("turnOn.deleted")),
					line(t("turnOn.backups")),
					line(t("turnOn.shared")),
					line(t("turnOn.web")),
					line(t("turnOn.key")),
				]}
				status="ready"
			/>
		) : (
			<View style={{ gap: space[4] }}>
				<ChangeList
					changes={[line(t("turnOff.readable")), line(t("turnOff.key"))]}
					holds={[line(t("turnOff.keptData")), line(t("turnOff.keptSignIn"))]}
					status="ready"
				/>
				<TextField
					autoComplete="current-password"
					disabled={pw.busy}
					label={ts("password")}
					onChangeText={pw.type}
					secure
					value={pw.password}
				/>
				<StepError text={pw.error} />
			</View>
		);
	}

	function footer(current: Run) {
		if (current.phase === "confirm")
			return (
				<>
					<Button label={tc("cancel")} onPress={close} variant="text" />
					<Button
						busy={pw.busy}
						disabled={pw.busy || (!on && pw.password === "")}
						label={on ? t("turnOn.confirm") : t("turnOff.confirm")}
						onPress={() => void confirm()}
						variant={on ? "filled" : "danger"}
					/>
				</>
			);
		if (current.phase === "running")
			return current.progress?.step === "finishing" ? undefined : (
				<Button
					disabled={current.stopping}
					label={current.stopping ? t("run.stopping") : t("run.stop")}
					onPress={protectionRun.stop}
					variant="outlined"
				/>
			);
		const { result } = current;
		const action =
			result.ok || current.stopped ? "close" : ACTION[result.reason];
		if (action === "retry")
			return <Button label={tc("retry")} onPress={start} variant="filled" />;
		if (action === "key" && onMakeKey)
			return (
				<Button
					label={t("row.makeNewKey")}
					onPress={() => {
						close();
						onMakeKey();
					}}
					variant="filled"
				/>
			);
		return (
			<Button
				label={result.ok ? tc("done") : tc("close")}
				onPress={close}
				variant="filled"
			/>
		);
	}

	return (
		<Sheet
			detents={["large"]}
			footer={footer(run)}
			locked={run.phase === "running" || pw.busy}
			onClose={close}
			title={title(run)}
			visible
		>
			<SheetBody>{body(run)}</SheetBody>
		</Sheet>
	);
}
