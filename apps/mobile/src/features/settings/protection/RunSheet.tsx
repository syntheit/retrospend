import { asKeyFlowError, enableFailureFor } from "@retrospend/crypto/client";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { SheetBody } from "@/features/write/parts";
import { keyHolderFor } from "@/protection/key-holder";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { ChangeList } from "@/ui/ChangeList";
import { Sheet } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { ElsewhereWords } from "./ElsewhereSheet";
import { StepError } from "./EnableSteps";
import { RunSteps } from "./RunSteps";
import { protectionRun, type Reason, type Run, targetOf } from "./run";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";
import { useTurnedOffElsewhere } from "./useTurnedOffElsewhere";

const line = (label: string) => ({ key: label, label, value: "" });

/**
 * The one action of each refusal once it is known what protection is: back to
 * the password to try again, make a key, or close. Its words are the
 * catalog's `reason`, by the same names.
 */
export const REASON_ACTIONS: Record<Reason, "retry" | "key" | "close"> = {
	unsent_changes: "retry",
	offline: "retry",
	changed: "retry",
	figures_differ: "retry",
	no_recovery_key: "key",
	app_update: "close",
	password: "retry",
	// Trying again helps only once the budget is no longer shared.
	shared_budget: "close",
	server_incomplete: "close",
	failed: "retry",
};

type Ended = Extract<Run, { phase: "done" }>;

/**
 * Try again asks for the password and goes on with the run, so it is the one
 * action while nobody knows what protection is, and while the switch is made
 * but the run did not end.
 */
function actionOf(end: Ended): "retry" | "key" | "close" {
	if (end.ok) return "close";
	const { protection, direction, stopped, reason } = end;
	// Sending goes on after a stop; `changed` means there is nothing left to send.
	if (direction === "send")
		return reason === "changed" ||
			(!stopped && REASON_ACTIONS[reason] === "close")
			? "close"
			: "retry";
	if (protection === "unknown" || protection === targetOf(direction))
		return "retry";
	return stopped ? "close" : REASON_ACTIONS[reason];
}

/** Opening the keys with the password checks it, and is what the run proves to the server with. */
function usePasswordCheck() {
	const t = useTranslations("protection");
	const { api, baseUrl, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Moves when the screen closes, so a check that ends later says nothing.
	const asked = useRef(0);
	async function check(): Promise<boolean> {
		if (busy || !api || !baseUrl || !me) return false;
		const mine = ++asked.current;
		setBusy(true);
		setError(null);
		try {
			await keyHolderFor({ baseUrl, userId: me.id }).unlock(
				password,
				api.protection,
			);
			if (asked.current !== mine) return false;
			setPassword("");
			return true;
		} catch (failure) {
			if (asked.current === mine)
				setError(t(`errors.${enableFailureFor(asKeyFlowError(failure).code)}`));
			return false;
		} finally {
			if (asked.current === mine) setBusy(false);
		}
	}
	const type = (text: string) => {
		setPassword(text);
		setError(null);
	};
	const clear = () => {
		asked.current += 1;
		type("");
		setBusy(false);
	};
	return { password, type, clear, busy, error, check };
}

/**
 * Turning protection on or off, or sending what was left when it was turned
 * off elsewhere: what will happen and one confirm, the
 * progress (it cannot be swiped away, only stopped before the switch), then
 * how it ended and what the server says protection is. Turning off ends in a
 * toast with no Undo.
 */
export function RunSheet({
	onMakeKey,
}: {
	/** The way to a recovery key, for the refusal that asks for one. */
	onMakeKey?: () => void;
}) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const ts = useTranslations("mobile.signIn");
	const { space } = useTheme();
	const toast = useToast();
	const { scope, run, deps } = useProtectionRun();
	const pw = usePasswordCheck();
	const unsent = useTurnedOffElsewhere();
	const exporter = useProtectedExport();
	// These end in a toast; turning on ends on its own screen.
	const toasted =
		run?.phase === "done" && run.ok && run.direction !== "on"
			? run.direction
			: null;
	// The server says protected again before anything started.
	const moot =
		run?.phase === "confirm" && run.direction === "send" && unsent === null;
	useEffect(() => protectionRun.leave, []);
	useEffect(() => {
		if (moot) protectionRun.close();
	}, [moot]);
	useEffect(() => {
		if (!toasted) return;
		toast.show({
			message: toasted === "off" ? t("turnOff.done") : t("send.done"),
		});
		protectionRun.close();
	}, [toasted, t, toast]);
	if (!run || toasted || moot) return null;

	const on = run.direction === "on";
	const close = () => {
		pw.clear();
		protectionRun.close();
	};

	/** Why it ended, then what the server said protection is: never a guess. */
	function endText(end: Ended): string {
		if (end.ok) return t("turnOn.done");
		if (end.direction === "send") {
			if (end.reason === "changed") return t("send.changed");
			// A refusal that holds says more than the stop does.
			return end.stopped && end.reason !== "server_incomplete"
				? t("run.stopped")
				: t(`reason.${end.reason}`);
		}
		const why = end.stopped ? t("run.stopped") : t(`reason.${end.reason}`);
		return `${why} ${t(`run.${end.protection}`)}`;
	}

	function title(current: Run) {
		if (current.direction === "send")
			return current.phase === "running" ? t("send.running") : t("send.title");
		if (current.phase === "running")
			return on ? t("turnOn.running") : t("turnOff.running");
		return on ? t("turnOn.title") : t("turnOff.title");
	}

	function body(current: Run) {
		if (current.phase === "running")
			return (
				<RunSteps direction={current.direction} progress={current.progress} />
			);
		if (current.phase === "done")
			return <Text accessibilityRole="alert">{endText(current)}</Text>;
		// Said until the person types the next one.
		const refused =
			current.refused && pw.password === "" ? t("reason.password") : null;
		return (
			<View style={{ gap: space[4] }}>
				{current.direction === "send" ? (
					<ElsewhereWords unsent={unsent ?? 0} />
				) : on ? (
					<ChangeList
						changes={[
							line(t("turnOn.deleted")),
							line(t("enable.what.backups")),
							line(t("enable.what.shared")),
							line(t("turnOn.web")),
							line(t("turnOn.key")),
						]}
						status="ready"
					/>
				) : (
					<ChangeList
						changes={[line(t("turnOff.readable"))]}
						holds={[line(t("turnOff.keptData")), line(t("turnOff.keptSignIn"))]}
						status="ready"
					/>
				)}
				<TextField
					autoComplete="current-password"
					disabled={pw.busy}
					label={ts("password")}
					onChangeText={pw.type}
					secure
					value={pw.password}
				/>
				<StepError text={pw.error ?? refused} />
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
						disabled={pw.busy || pw.password === ""}
						label={
							current.direction === "send"
								? t("elsewhere.confirm")
								: on
									? t("turnOn.confirm")
									: t("turnOff.confirm")
						}
						onPress={() => {
							if (deps) void protectionRun.confirm(current, deps, pw.check);
						}}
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
		const action = actionOf(current);
		if (action === "retry")
			return (
				<Button
					label={tc("retry")}
					onPress={() => protectionRun.show(scope, current.direction)}
					variant="filled"
				/>
			);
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
		const done = (
			<Button
				label={current.ok ? tc("done") : tc("close")}
				onPress={close}
				variant="filled"
			/>
		);
		// Nothing was deleted: a copy can still be made from what the phone holds.
		if (!current.ok && current.reason === "server_incomplete" && exporter)
			return (
				<>
					<Button
						busy={exporter.busy}
						disabled={exporter.busy}
						label={t("page.export")}
						onPress={exporter.run}
						variant="outlined"
					/>
					{done}
				</>
			);
		return done;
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
