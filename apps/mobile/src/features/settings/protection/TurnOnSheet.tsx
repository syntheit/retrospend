import { type ComponentRef, useEffect, useRef, useState } from "react";
import { Keyboard, ScrollView, View } from "react-native";
import { useTranslations } from "use-intl";
import { EntryComposer } from "@/features/entry/EntryComposer";
import { useFeedback } from "@/features/feedback/FeedbackProvider";
import { useSecretCover } from "@/protection/useSecretCover";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { TextAction } from "@/ui/TextAction";
import { ToastProvider } from "@/ui/Toast";
import { RunSteps } from "./RunSteps";
import { protectionRun, type Run, type RunHost } from "./run";
import { actionOf, REPORTED } from "./runEnd";
import { StoppingExpenses } from "./StoppingExpenses";
import { ConfirmBody, ConfirmFooter, screenOf, TITLES } from "./TurnOnConfirm";
import { isKnownOff, NotOnStep, OnStep } from "./TurnOnEnd";
import type { ProtectionRead } from "./useProtectionStatus";
import { useStoppingRows } from "./useStoppingRows";
import { useTurnOn } from "./useTurnOn";

/**
 * Turning on Advanced protection, one sheet from what happens to On: the
 * recovery key, the new password, then the run. Nothing on the account changes
 * before the last button of the password's screen, which sends the keys and goes
 * straight on with the run. A phone that has the keys already asks for one
 * password. `host`: the screen it belongs to, since two can be mounted at once.
 */
export function TurnOnSheet({
	host,
	read,
	onMakeKey,
	random,
}: {
	host: RunHost;
	/** What the server says of the account's keys (useProtectionStatus), and the way to ask again. */
	read: ProtectionRead;
	/** The way to a recovery key, for the refusal that asks for one and for keys whose recovery key is lost. */
	onMakeKey?: () => void;
	/** Tests only: the choice of which two groups to ask for. */
	random?: (below: number) => number;
}) {
	const t = useTranslations("protection");
	const tc = useTranslations("mobile.common");
	const ta = useTranslations("mobile.account");
	const { space } = useTheme();
	const body = useSheetBodySize();
	const feedback = useFeedback();
	const on = useTurnOn(host, read, random);
	const { run, setup } = on;
	useSecretCover(run !== null);
	const stopping = useStoppingRows(run);
	/** The expense that is open in this sheet, of the run that named it. */
	const [open, setOpen] = useState<{ of: Run; id: string } | null>(null);

	const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
	const focusAt = useRef(0);
	const showField = () => scroll.current?.scrollTo({ y: focusAt.current });
	// biome-ignore lint/correctness/useExhaustiveDependencies: it reads refs alone
	useEffect(() => {
		// The sheet has shrunk only once the keyboard is up.
		const up = Keyboard.addListener("keyboardDidShow", showField);
		return () => up.remove();
	}, []);

	if (!run) return null;

	function title(current: Run): string {
		if (current.phase === "running") return t("turnOn.running");
		if (current.phase === "done") {
			if (current.ok || current.protection === "protected")
				return t("turnOn.done");
			return isKnownOff(current) ? t("turnOn.offTitle") : t("row.title");
		}
		const screen = screenOf(on);
		if (screen !== "onePassword") return t(TITLES[screen]);
		return on.way === "finish"
			? t("enable.finish.title")
			: t("enable.what.title");
	}

	const report = (
		<View style={{ alignItems: "flex-start", marginStart: -space[2] }}>
			<TextAction
				label={ta("feedback")}
				onPress={() => {
					on.close();
					feedback.open({ afterSheet: true });
				}}
			/>
		</View>
	);
	const makeKey = onMakeKey
		? () => {
				on.close();
				onMakeKey();
			}
		: undefined;

	function content(current: Run) {
		if (current.phase === "running")
			return <RunSteps direction="on" progress={current.progress} />;
		if (current.phase === "confirm")
			return (
				<ConfirmBody
					on={on}
					onFocusAt={(y) => {
						focusAt.current = y;
						showField();
					}}
					onMakeKey={makeKey}
					report={report}
				/>
			);
		if (current.ok)
			return (
				<OnStep
					email={on.email}
					hadOldKey={on.isForeign}
					password={on.password}
				/>
			);
		if (stopping)
			return (
				<StoppingExpenses
					onOpen={(id) => setOpen({ of: current, id })}
					rows={stopping}
				/>
			);
		return (
			<>
				<NotOnStep end={current} password={on.password} />
				{!current.stopped && REPORTED.has(current.reason) ? report : null}
			</>
		);
	}

	const main = (label: string, onPress: () => void) => (
		<Button label={label} onPress={onPress} variant="filled" />
	);
	function footer(current: Run) {
		if (current.phase === "confirm") return <ConfirmFooter on={on} />;
		if (current.phase === "running")
			return current.progress?.step === "finishing" ? undefined : (
				<Button
					disabled={current.stopping}
					label={current.stopping ? t("run.stopping") : t("run.stop")}
					onPress={protectionRun.stop}
					variant="outlined"
				/>
			);
		if (current.ok) return main(tc("done"), on.close);
		const action = stopping?.next ?? actionOf(current);
		// One the person stopped can go on at once.
		if (action === "retry" || (current.stopped && isKnownOff(current)))
			return (
				<>
					<Button label={t("resume.later")} onPress={on.close} variant="text" />
					{main(tc("retry"), on.tryAgain)}
				</>
			);
		if (action === "reload" && stopping)
			return main(tc("retry"), stopping.reload);
		if (action === "key" && makeKey) return main(t("row.makeNewKey"), makeKey);
		return main(tc("close"), on.close);
	}

	if (open?.of === run) {
		const back = () => setOpen(null);
		return (
			<Sheet detents={["large"]} dismiss="none" grouped onClose={back} visible>
				<View style={body}>
					<EntryComposer editId={open.id} onDone={back} surface />
				</View>
			</Sheet>
		);
	}
	const isAsking = run.phase === "confirm";
	// A look aside from the first screen: every way out of it leads back there.
	const aside =
		isAsking && setup.state.step === "features"
			? () => setup.go("what")
			: undefined;
	return (
		<Sheet
			detents={["large"]}
			footer={footer(run)}
			footerApart={false}
			holdsSwipe={on.holds || aside !== undefined}
			locked={run.phase === "running" || setup.state.busy || on.pw.busy}
			note={isAsking ? on.note : null}
			noteTone="danger"
			onClose={aside ?? on.askToClose}
			systemBack={aside ?? (on.holds ? on.askToClose : undefined)}
			title={title(run)}
			visible
		>
			{/* The app's own toast is under this sheet, so what a step says shows in here. */}
			<ToastProvider inSheet>
				<ScrollView
					contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
					keyboardShouldPersistTaps="handled"
					ref={scroll}
					style={body}
				>
					{content(run)}
				</ScrollView>
			</ToastProvider>
		</Sheet>
	);
}
