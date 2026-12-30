import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useFeedback } from "@/features/feedback/FeedbackProvider";
import { SheetBody } from "@/features/write/parts";
import { goesOnProtected } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet } from "@/ui/Sheet";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { useToast } from "@/ui/Toast";
import { ElsewhereWords } from "./ElsewhereSheet";
import { Points } from "./Points";
import { RunSteps } from "./RunSteps";
import { protectionRun, type Run } from "./run";
import { actionOf, type Ended, endText, REPORTED } from "./runEnd";
import { OnePasswordStep } from "./SetupSteps";
import { type SheetSay, SheetToast } from "./SheetToast";
import { usePasswordCheck } from "./usePasswordCheck";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";
import {
	useWithoutPreview,
	WithoutChanges,
	WithoutOffer,
} from "./WithoutSteps";

/**
 * Turning protection off, or sending what was left when it was turned
 * off elsewhere: what will happen and one confirm, the
 * progress (it cannot be swiped away, only stopped before the switch), then
 * how it ended and what the server says protection is. It ends in a
 * toast with no Undo. Turning on has a sheet of its own (TurnOnSheet).
 */
export function RunSheet({
	onMakeKey,
}: {
	/** The way to a recovery key, for the refusal that asks for one. */
	onMakeKey?: () => void;
}) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const ta = useTranslations("mobile.account");
	const feedback = useFeedback();
	const { space } = useTheme();
	const toast = useToast();
	const { scope, run: any, deps } = useProtectionRun();
	const run = any?.direction === "on" ? null : any;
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
		onOut: () => setTriedIn(run),
	});
	const toasted =
		run?.phase === "done" && run.ok
			? run.direction === "send"
				? run.again
					? "send.doneAgain"
					: "send.done"
				: "turnOff.done"
			: null;
	// The server says protected again before anything started.
	const moot =
		run?.phase === "confirm" && run.direction === "send" && unsent === null;
	useEffect(() => () => protectionRun.leave("page"), []);
	useEffect(() => {
		if (moot) protectionRun.close();
	}, [moot]);
	useEffect(() => {
		if (!toasted) return;
		toast.show({ message: t(toasted) });
		protectionRun.close();
	}, [toasted, t, toast]);
	if (!run || toasted || moot) return null;

	const report = (
		<TextAction
			label={ta("feedback")}
			onPress={() => {
				protectionRun.close();
				feedback.open({ afterSheet: true });
			}}
		/>
	);
	function endWords(end: Ended): string | null {
		if (end.ok) return null;
		if (end.direction !== "send") return endText(end, t);
		if (end.reason === "changed")
			return t(end.again ? "reason.failed" : "send.changed");
		// A refusal that holds says more than the stop does.
		return end.stopped && end.reason !== "server_incomplete"
			? t("run.stopped")
			: t(`reason.${end.reason}`);
	}

	function title(current: Run) {
		if (current.direction === "send") {
			if (current.phase === "confirm" ? goesOnProtected(way) : current.again)
				return t("elsewhere.goOn");
			if (current.phase !== "running") return t("send.title");
			return t(current.empty ? "turnOff.running" : "send.running");
		}
		if (current.phase === "running") return t("turnOff.running");
		return current.direction === "without"
			? t("without.title")
			: t("turnOff.title");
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
		if (current.phase === "done" && !current.ok && current.without)
			return <WithoutOffer update={current.reason === "app_update"} />;
		if (current.phase === "done")
			return (
				<>
					<Text accessibilityRole="alert">{endWords(current)}</Text>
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
				) : (
					<Points
						points={[
							{
								key: "read",
								title: t("turnOff.readTitle"),
								text: t("turnOff.readable"),
							},
							{ key: "web", title: t("turnOff.web") },
							{
								key: "kept",
								title: t("turnOff.keptTitle"),
								text: t("turnOff.kept"),
							},
						]}
					/>
				)}
				<OnePasswordStep
					disabled={pw.busy}
					isNew={false}
					onSubmit={confirm}
					onType={pw.type}
					value={pw.password}
				>
					{pw.failed ? report : null}
				</OnePasswordStep>
			</View>
		);
	}
	const canConfirm = !pw.busy && pw.password !== "" && !(isWithout && !preview);
	function confirm() {
		if (run?.phase !== "confirm" || !deps || !canConfirm) return;
		const told = { digest: preview?.digest, way };
		void protectionRun.confirm(run, deps, pw.check, told);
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
						disabled={!preview || !exporter || exporter.blocked}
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
						disabled={!canConfirm}
						label={
							current.direction === "send"
								? t(
										goesOnProtected(way)
											? "elsewhere.goOn"
											: "elsewhere.confirm",
									)
								: isWithout
									? t("without.confirm")
									: t("turnOff.confirm")
						}
						onPress={confirm}
						variant="danger"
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
						disabled={exporter.blocked}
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
