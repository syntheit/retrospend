import { useEffect, useRef } from "react";
import { Platform, View } from "react-native";
import { useTranslations } from "use-intl";
import { useSignOut } from "@/features/account/useSignOut";
import { SheetBody } from "@/features/write/parts";
import { goesOnProtected, type WayOut } from "@/protection/lifecycle-context";
import { useTheme } from "@/theme";
import { Button } from "@/ui/Button";
import { Sheet } from "@/ui/Sheet";
import { SHEET_LEAVES_MS } from "@/ui/sheetContext";
import { Text } from "@/ui/Text";
import { TextAction } from "@/ui/TextAction";
import { type ChoiceHost, protectionRun } from "./run";
import { type SheetSay, SheetToast } from "./SheetToast";
import { useProtectedExport } from "./useProtectedExport";
import { useProtectionRun } from "./useProtectionRun";
import { useTurnedOffElsewhere, useWayOut } from "./useTurnedOffElsewhere";

/**
 * How long the password step waits when the sheet tells of no dismissal: long
 * on iOS, where it does (SheetFrame.ios), so the timer does not get there first.
 */
const HANDOVER_MS =
	Platform.OS === "ios" ? 3 * SHEET_LEAVES_MS : SHEET_LEAVES_MS;

/** What each way out says first. */
const SAYS = {
	confirm: ["says"],
	accept: ["incomplete", "mayHave"],
	again: ["again", "mayHave"],
	lacking: ["says", "mayHave"],
	lackingAgain: ["rowAgain", "mayHave"],
	leave: ["says", "noProof"],
} as const satisfies Record<WayOut, readonly string[]>;

/** What the server reports, what this phone may have that it does not, and what has not left the phone, said before both the choice and the password. */
export function ElsewhereWords({
	unsent,
	way,
}: {
	unsent: number;
	way: WayOut;
}) {
	const t = useTranslations("protection.elsewhere");
	const unlock = useTranslations("protection.unlock");
	const { space } = useTheme();
	const warning = goesOnProtected(way)
		? t("warning")
		: unlock("turnOffWarning");
	return (
		<View style={{ gap: space[2] }}>
			{SAYS[way].map((key) => (
				<Text key={key}>{t(key)}</Text>
			))}
			<Text>{t("unsent", { count: unsent })}</Text>
			{way === "leave" ? null : <Text weight="semibold">{warning}</Text>}
		</View>
	);
}

/**
 * Turned off elsewhere: the person decides. Go on (to the password step, which
 * starts the run), keep protection on (nothing changes) or sign out. Where this
 * phone may have rows the server lost, the export comes first.
 */
export function ElsewhereSheet({
	host,
	onConfirm,
}: {
	host: ChoiceHost;
	/** Shows the password step, once this sheet has left. */
	onConfirm: () => void;
}) {
	const t = useTranslations("protection");
	const ta = useTranslations("mobile.account");
	const { choice } = useProtectionRun();
	const unsent = useTurnedOffElsewhere();
	const way = useWayOut() ?? "confirm";
	const mayBeLast = way !== "confirm";
	const signOut = useSignOut(undefined, mayBeLast);
	const say: SheetSay = useRef(null);
	// Offered only where this phone may hold the last copy.
	const exporter = useProtectedExport({ records: true, sheet: say });
	const open = choice === host;
	/**
	 * The one go-on waiting: a later tap replaces it, and only it opens the next
	 * step, once, at the sheet's dismissal or by the timer.
	 */
	const next = useRef<(() => void) | null>(null);
	// The server says protected again: there is nothing left to decide.
	useEffect(() => {
		if (open && unsent === null) protectionRun.closeChoice();
	}, [open, unsent]);
	// Left with the page: it does not wait there to show again. Over the tabs it
	// stays, so a lock in between does not answer it.
	useEffect(
		() => () => {
			if (host !== "page") return;
			next.current = null;
			protectionRun.closeChoice();
		},
		[host],
	);
	const goOn = () => {
		protectionRun.closeChoice();
		const go = () => {
			clearTimeout(timer);
			if (next.current !== go) return;
			next.current = null;
			onConfirm();
		};
		// The next sheet waits for this one to leave.
		const timer = setTimeout(go, HANDOVER_MS);
		next.current = go;
	};
	// It stays mounted while closed, so that its dismissal is heard.
	return (
		<Sheet
			detents={["large"]}
			footer={
				<>
					<Button
						label={t("elsewhere.keep")}
						onPress={protectionRun.closeChoice}
						variant="outlined"
					/>
					{way === "leave" ? null : (
						<Button
							label={t(
								goesOnProtected(way) ? "elsewhere.goOn" : "elsewhere.confirm",
							)}
							onPress={goOn}
							variant="danger"
						/>
					)}
				</>
			}
			onClose={protectionRun.closeChoice}
			onDismissed={() => next.current?.()}
			title={t("row.title")}
			visible={open && unsent !== null}
		>
			<SheetToast isUp={open && unsent !== null} say={say}>
				<SheetBody>
					<ElsewhereWords unsent={unsent ?? 0} way={way} />
					{mayBeLast && exporter ? (
						<TextAction
							disabled={exporter.blocked}
							label={t("page.export")}
							onPress={exporter.run}
						/>
					) : null}
					<TextAction
						// Nothing waiting, nothing to say it discards (useSignOut).
						label={unsent === 0 ? ta("signOut") : t("elsewhere.signOut")}
						onPress={() => void signOut()}
						tone="danger"
					/>
				</SheetBody>
			</SheetToast>
		</Sheet>
	);
}
