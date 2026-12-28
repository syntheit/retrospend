import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { EntryComposer } from "@/features/entry/EntryComposer";
import { useFeedback } from "@/features/feedback/FeedbackProvider";
import { SheetBody } from "@/features/write/parts";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { ChangeList } from "@/ui/ChangeList";
import { Note } from "@/ui/Note";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { TextField } from "@/ui/TextField";
import { useToast } from "@/ui/Toast";
import { ElsewhereWords } from "./ElsewhereSheet";
import { RunSteps } from "./RunSteps";
import { protectionRun, type Reason, type Run, targetOf } from "./run";
import { type SheetSay, SheetToast } from "./SheetToast";
import { StoppingExpenses } from "./StoppingExpenses";
import { usePasswordCheck } from "./usePasswordCheck";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";
import { useSendsNoEmail } from "./useSendsNoEmail";
import { useStoppingRows } from "./useStoppingRows";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";
import {
	line,
	useWithoutPreview,
	WithoutChanges,
	WithoutOffer,
} from "./WithoutSteps";

/**
 * The one action of each refusal once it is known what protection is: back to
 * the password to try again, make a key, or close. Its words are the
 * catalog's `reason`, by the same names.
 */
export const REASON_ACTIONS: Record<Reason, "retry" | "key" | "close"> = {
	unsent_changes: "retry",
	offline: "retry",
	no_answer: "retry",
	changed: "retry",
	figures_differ: "retry",
	no_recovery_key: "key",
	foreign_keys: "close",
	app_update: "close",
	time_zone: "retry",
	password: "retry",
	// Trying again helps only once the budget is no longer shared.
	shared_budget: "close",
	// Nor before the import is over, on the web.
	import_waiting: "close",
	server_incomplete: "close",
	sync_issues: "close",
	too_many_switches: "close",
	records_lost: "close",
	nothing_left: "close",
	rows_invalid: "close",
	failed: "retry",
};

/** The refusals the person can do nothing about, so the report is offered. */
const REPORTED: ReadonlySet<Reason> = new Set(["figures_differ", "failed"]);

type Ended = Extract<Run, { phase: "done" }>;

/**
 * Try again asks for the password and goes on with the run, so it is the one
 * action while nobody knows what protection is, and while the switch is made
 * but the run did not end.
 */
function actionOf(end: Ended): "retry" | "key" | "close" {
	if (end.ok) return "close";
	const { protection, direction, stopped, reason } = end;
	if (end.again) return "retry";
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
	const ta = useTranslations("mobile.account");
	const feedback = useFeedback();
	const { space } = useTheme();
	const toast = useToast();
	const { scope, run, deps } = useProtectionRun();
	const pw = usePasswordCheck(run?.phase === "confirm" ? run : null);
	const unsent = useTurnedOffElsewhere();
	const way = useWayOut() ?? "confirm";
	const without = useWithoutPreview(run);
	const preview = without && "preview" in without ? without.preview : null;
	/** The step an export was tried in: a `without` goes on only then. */
	const [triedIn, setTriedIn] = useState<Run | null>(null);
	const isWithout = run?.direction === "without";
	// Only a step that got that far can have been refused for its password.
	const needsExport =
		run?.phase === "confirm" && isWithout && triedIn !== run && !run.refused;
	const say: SheetSay = useRef(null);
	// Offered only where records are lost, or the server may lack some.
	const exporter = useProtectedExport({
		records: true,
		sheet: say,
		onTried: () => setTriedIn(run),
	});
	const stopping = useStoppingRows(run);
	const noEmail = useSendsNoEmail(useSession().api);
	/** The expense that is open in this sheet, of the run that named it. */
	const [open, setOpen] = useState<{ of: Run; id: string } | null>(null);
	const composerSize = useSheetBodySize();
	// These end in a toast; turning on ends on its own screen.
	const toasted =
		run?.phase === "done" && run.ok && run.direction !== "on"
			? run.direction === "send"
				? run.again
					? "send.doneAgain"
					: "send.done"
				: "turnOff.done"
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
		toast.show({ message: t(toasted) });
		protectionRun.close();
	}, [toasted, t, toast]);
	if (!run || toasted || moot) return null;

	const on = run.direction === "on";
	const report = (
		<TextAction
			label={ta("feedback")}
			onPress={() => {
				protectionRun.close();
				feedback.open({ afterSheet: true });
			}}
		/>
	);
	/** Why it ended, then what the server said protection is: never a guess. */
	function endText(end: Ended): string {
		if (end.ok) return t("turnOn.done");
		if (end.direction === "send") {
			if (end.reason === "changed")
				return t(end.again ? "reason.failed" : "send.changed");
			// A refusal that holds says more than the stop does.
			return end.stopped && end.reason !== "server_incomplete"
				? t("run.stopped")
				: t(`reason.${end.reason}`);
		}
		// The person's own rows are named, and listed instead of this text
		// (StoppingExpenses): without any, someone else's stop it.
		const isNamed = end.direction === "on" && end.reason === "rows_invalid";
		const why = end.stopped
			? t("run.stopped")
			: t(isNamed ? "turnOn.named" : `reason.${end.reason}`);
		const now =
			end.protection === "unchanged"
				? end.direction === "on"
					? "notTurnedOn"
					: "notTurnedOff"
				: end.protection;
		return `${why} ${t(`run.${now}`)}`;
	}

	function title(current: Run) {
		if (current.direction === "send") {
			if (current.phase === "confirm" ? way === "again" : current.again)
				return t("elsewhere.goOn");
			if (current.phase !== "running") return t("send.title");
			return t(current.empty ? "turnOff.running" : "send.running");
		}
		if (current.phase === "running")
			return on ? t("turnOn.running") : t("turnOff.running");
		if (current.direction === "without") return t("without.title");
		// Once it ran, on or not, "before you turn it on" is over.
		if (on && current.phase === "done") return t("row.title");
		return on ? t("turnOn.title") : t("turnOff.title");
	}

	function body(current: Run) {
		if (current.phase === "running")
			return (
				<RunSteps
					again={current.again}
					direction={current.direction}
					empty={current.empty}
					progress={current.progress}
				/>
			);
		if (stopping)
			return (
				<StoppingExpenses
					onOpen={(id) => setOpen({ of: current, id })}
					rows={stopping}
				/>
			);
		if (current.phase === "done" && !current.ok && current.without)
			return <WithoutOffer update={current.reason === "app_update"} />;
		if (current.phase === "done")
			return (
				<>
					<Text accessibilityRole="alert">{endText(current)}</Text>
					{!current.ok && !current.stopped && REPORTED.has(current.reason)
						? report
						: null}
				</>
			);
		if (without && "reason" in without)
			return (
				<Text accessibilityRole="alert">
					{t(
						without.reason === "changed"
							? "without.nothingLost"
							: `reason.${without.reason}`,
					)}
				</Text>
			);
		if (needsExport) return <WithoutChanges preview={preview} />;
		return (
			<View style={{ gap: space[4] }}>
				{current.direction === "send" ? (
					<ElsewhereWords unsent={unsent ?? 0} way={way} />
				) : isWithout ? (
					<WithoutChanges preview={preview} />
				) : on ? (
					<>
						{noEmail ? (
							<Note tone="attention">{t("enable.what.noEmail")}</Note>
						) : null}
						<ChangeList
							changes={[
								line(t("turnOn.deleted")),
								line(t("enable.what.backups")),
								line(t("enable.what.shared")),
								line(t("turnOn.web")),
								// Not true where no email can be sent: the key alone
								// is no way back then.
								...(noEmail ? [] : [line(t("turnOn.key"))]),
							]}
							status="ready"
						/>
					</>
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
				{pw.failed ? report : null}
			</View>
		);
	}

	function footer(current: Run) {
		if (without && "reason" in without) {
			const { reason } = without;
			const isLeft = reason !== "nothing_left";
			return (
				<Button
					label={
						// Nothing is lost any more: the ordinary turn-off does it.
						reason === "changed"
							? t("turnOff.confirm")
							: isLeft
								? tc("retry")
								: tc("close")
					}
					onPress={() =>
						isLeft ? protectionRun.show(scope, "off") : protectionRun.close()
					}
					variant="filled"
				/>
			);
		}
		const cancel = (
			<Button
				label={tc("cancel")}
				onPress={protectionRun.close}
				variant="text"
			/>
		);
		if (needsExport)
			return (
				<>
					{cancel}
					<Button
						busy={exporter?.busy}
						disabled={!preview || !exporter || exporter.busy}
						label={t("page.export")}
						onPress={() => exporter?.run()}
						variant="filled"
					/>
				</>
			);
		if (current.phase === "confirm")
			return (
				<>
					{cancel}
					<Button
						busy={pw.busy}
						disabled={pw.busy || pw.password === "" || (isWithout && !preview)}
						label={
							current.direction === "send"
								? t(way === "again" ? "elsewhere.goOn" : "elsewhere.confirm")
								: isWithout
									? t("without.confirm")
									: on
										? t("turnOn.confirm")
										: t("turnOff.confirm")
						}
						onPress={() => {
							const told = { digest: preview?.digest, way };
							if (deps)
								void protectionRun.confirm(current, deps, pw.check, told);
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
		// The text says to open the other phones first: trying again is the
		// verb, going on without the records the quiet way.
		if (!current.ok && current.without)
			return (
				<>
					<Button
						label={t("without.continue")}
						onPress={() => protectionRun.show(scope, "without")}
						variant="outlined"
					/>
					<Button
						label={tc("retry")}
						onPress={() => protectionRun.show(scope, "off")}
						variant="filled"
					/>
				</>
			);
		const action = stopping?.next ?? actionOf(current);
		if (action === "retry" || action === "reload")
			return (
				<Button
					label={tc("retry")}
					onPress={() => {
						if (action === "reload") stopping?.reload();
						else protectionRun.show(scope, current.direction);
					}}
					variant="filled"
				/>
			);
		if (action === "key" && onMakeKey)
			return (
				<Button
					label={t("row.makeNewKey")}
					onPress={() => {
						protectionRun.close();
						onMakeKey();
					}}
					variant="filled"
				/>
			);
		const done = (
			<Button
				label={current.ok ? tc("done") : tc("close")}
				onPress={protectionRun.close}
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

	// Said until the person types the next one.
	const refused =
		run.phase === "confirm" && run.refused && pw.password === ""
			? t("reason.password")
			: null;
	const back = () => setOpen(null);
	if (open?.of === run)
		return (
			<Sheet detents={["large"]} dismiss="none" grouped onClose={back} visible>
				<View style={composerSize}>
					<EntryComposer editId={open.id} onDone={back} surface />
				</View>
			</Sheet>
		);
	return (
		<Sheet
			detents={["large"]}
			footer={footer(run)}
			locked={run.phase === "running" || pw.busy}
			note={pw.error ?? refused}
			noteTone="danger"
			onClose={protectionRun.close}
			title={title(run)}
			visible
		>
			<SheetToast say={say}>
				<SheetBody>{body(run)}</SheetBody>
			</SheetToast>
		</Sheet>
	);
}
