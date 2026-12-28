import {
	type FailureCode,
	failureCode,
	isFinalFailure,
	type EnableDraft,
	pickConfirmGroups,
	randomBelow,
} from "@retrospend/crypto/client";
import { useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useTranslations } from "use-intl";
import { getPrimitives } from "@/crypto/native";
import { useSecretCover } from "@/protection/useSecretCover";
import { useTheme } from "@/theme";
import { Sheet, useSheetBodySize } from "@/ui/Sheet";
import { ToastProvider, useToast } from "@/ui/Toast";
import { EnableBody } from "./EnableBody";
import { backOf, EnableFooter } from "./EnableFooter";
import { confirmYouReady, passwordStepReady } from "./EnableSteps";
import { confirmMatches } from "./KeySteps";
import type { EnableStep } from "./types";
import { useEnableLifecycle } from "./useEnableLifecycle";
import { useKeyActions } from "./useKeyActions";

type Pair = readonly [number, number];

export type EnableSheetProps = {
	visible: boolean;
	/** The sheet was closed (the X, back or Cancel); the draft is already dropped. */
	onClose: () => void;
	/** The account's email, written into the saved key file. */
	account: string;
	/** Two-factor is on: the last step asks for a code too. */
	twoFactor: boolean;
	/**
	 * E2 Continue: derive the keys once (a busy moment). Each call answers with
	 * its own draft, whose `wipe` clears exactly the keys that call made; a
	 * call that rejects holds none and says why with an EnableFailure (a final
	 * code stays final; anything else reads as `failed`). The sheet wipes the draft it holds on
	 * close, unmount and Back from the methods, a draft it replaces, and a
	 * late one that arrives after its sheet is gone.
	 */
	makeKeys: (password: string) => Promise<EnableDraft>;
	/**
	 * Last step: sign in again if needed, send and read back with this draft.
	 * It must not wipe the draft (closing does). Reject with an EnableFailure
	 * to name why; anything else reads as `failed`. `code` is null when
	 * two-factor is off.
	 */
	save: (
		draft: EnableDraft,
		input: { password: string; code: string | null },
	) => Promise<void>;
	/** The keys are saved: on to sealing. Without it the sheet ends at "keys ready". */
	onContinue?: () => void;
	/** The server said it sends no email: the first step says what that means. */
	noEmail?: boolean;
	/** Tests only: the choice of which two groups to ask for. */
	random?: (below: number) => number;
};

const TITLES = {
	what: "enable.what.title",
	password: "enable.newPassword.title",
	methods: "enable.methods.title",
	saveKey: "recoveryKey.saveTitle",
	confirmKey: "recoveryKey.confirmTitle",
	confirmYou: "enable.confirmYou.title",
	done: "toast.keysSaved",
} as const satisfies Record<EnableStep, string>;

/** The default draw: the primitives' random bytes, unbiased (randomBelow). */
async function drawWith(): Promise<(below: number) => number> {
	const p = await getPrimitives();
	return (below) => randomBelow(p, below);
}

/**
 * Turning on Advanced protection, the phone's steps in one sheet: what changes,
 * a new password, a way back in (the recovery key: save it, retype two groups),
 * then the password again to save the keys. The sheet only shows steps and
 * calls back: making the keys, sending them and the read-back are the
 * caller's. Nothing typed or made stays in a closed sheet: closing, Cancel and
 * Back past the key all drop it. Sealing is another screen (RunSheet).
 */
export function EnableSheet({
	visible,
	onClose,
	account,
	twoFactor,
	makeKeys,
	save,
	onContinue,
	noEmail = false,
	random,
}: EnableSheetProps) {
	const t = useTranslations("protection");
	const toast = useToast();
	const { space } = useTheme();
	const body = useSheetBodySize();
	useSecretCover(visible);
	const [step, setStep] = useState<EnableStep>("what");
	const [next, setNext] = useState("");
	const [again, setAgain] = useState("");
	const [keyText, setKeyText] = useState<string | null>(null);
	const [keySaved, setKeySaved] = useState(false);
	const [pair, setPair] = useState<Pair | null>(null);
	const [typed, setTyped] = useState<readonly [string, string]>(["", ""]);
	const [wrong, setWrong] = useState<readonly [boolean, boolean]>([
		false,
		false,
	]);
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notReady, setNotReady] = useState(false);
	const [final, setFinal] = useState(false);
	// Moves when the sheet closes, so a copy or save started before is stale.
	const session = useRef(0);
	const keyActions = useKeyActions({ keyText, account, setError, session });

	function reset() {
		session.current += 1;
		setStep("what");
		setNext("");
		setAgain("");
		setKeyText(null);
		setKeySaved(false);
		setPair(null);
		setTyped(["", ""]);
		setWrong([false, false]);
		setPassword("");
		setCode("");
		setBusy(false);
		setError(null);
		setNotReady(false);
		setFinal(false);
	}

	// The controller owns what a closed sheet leaves behind: the draft's wipe,
	// the running flag, and what a job that outlives the sheet may do.
	const life = useEnableLifecycle<EnableDraft>({ open: visible, reset });

	function close() {
		// Not while a job runs: the keys are not cut off by a swipe or Android's back.
		if (!life.canClose()) return;
		life.closed();
		onClose();
	}

	function go(to: EnableStep) {
		setError(null);
		setNotReady(false);
		setStep(to);
	}

	async function makeThem() {
		if (life.running || !passwordStepReady(next, again)) return;
		setBusy(true);
		setError(null);
		const made = await life.makeDraft(() => makeKeys(next));
		// Late: the sheet closed meanwhile; the controller wiped what was made.
		if (made.status === "late" || made.status === "ignored") return;
		setBusy(false);
		if (made.status === "failed") {
			fail(failureCode(made.error));
			return;
		}
		// The new password is not needed again: the keys are made.
		setNext("");
		setAgain("");
		setKeyText(made.value.keyText);
		go("methods");
	}

	/** A refusal: its words, and a final one leaves only Close. */
	function fail(code: FailureCode) {
		if (code === "notMoved") return setNotReady(true);
		// The new password in the field for the old one: a slip, or they are one
		// and the same. Nobody here can tell, and `save` refuses it either way, so
		// the keys and the recovery key stay until the person goes back.
		if (code === "samePassword") setPassword("");
		setError(t(`errors.${code}`));
		setFinal(isFinalFailure(code));
	}

	/**
	 * The keys were made for the password that is set again now, so they go, and
	 * the recovery key with them. Unless the server may hold them already: then it
	 * may be the only one that counts.
	 */
	function backToPassword() {
		const hadKey = keySaved;
		const mayCount = life.draft?.mayBeStored() ?? true;
		life.back("methods");
		setKeyText(null);
		setKeySaved(false);
		setPair(null);
		go("password");
		if (hadKey)
			setError(
				t(mayCount ? "errors.recoveryKeyKeep" : "errors.recoveryKeyVoid"),
			);
	}

	async function confirmGroups() {
		// Back from the confirm step draws two new groups (K0 decision 1).
		const draw = random ?? (await drawWith());
		setPair((was) => pickConfirmGroups(draw, was ?? undefined));
		setTyped(["", ""]);
		setWrong([false, false]);
		go("confirmKey");
	}

	function checkGroups() {
		if (!keyText || !pair) return;
		const [a, b] = confirmMatches(keyText, pair, typed);
		setWrong([!a, !b]);
		if (a && b) {
			setKeySaved(true);
			go("methods");
		}
	}

	async function submit() {
		const draft = life.draft;
		// No draft: nothing to save (fails closed).
		if (life.running || !draft || !confirmYouReady(password, code, twoFactor))
			return;
		setBusy(true);
		setError(null);
		setNotReady(false);
		const sent = await life.run(() =>
			save(draft, { password, code: twoFactor ? code : null }),
		);
		if (sent.status === "late" || sent.status === "ignored") return;
		setBusy(false);
		if (sent.status === "failed") {
			fail(failureCode(sent.error));
			return;
		}
		// Saved and confirmed: nothing on this screen needs the key again.
		setPassword("");
		setCode("");
		setKeyText(null);
		go("done");
	}

	function finish() {
		toast.show({ message: t("toast.keysSaved") });
		if (onContinue) onContinue();
		else close();
	}

	const ready =
		step === "password"
			? passwordStepReady(next, again)
			: step === "confirmKey"
				? typed[0] !== "" && typed[1] !== ""
				: step === "methods"
					? keySaved
					: step === "confirmYou"
						? confirmYouReady(password, code, twoFactor)
						: true;

	const footer = (
		<EnableFooter
			busy={busy}
			continues={onContinue !== undefined}
			final={final}
			go={go}
			onBackToPassword={backToPassword}
			onCheckGroups={checkGroups}
			onClose={close}
			onConfirmGroups={confirmGroups}
			onFinish={finish}
			onMakeKeys={makeThem}
			onSubmit={submit}
			ready={ready}
			step={step}
		/>
	);

	return (
		<Sheet
			detents={["large"]}
			footer={footer}
			footerApart={false}
			locked={busy}
			// A final refusal has nothing else to show: it is the body.
			note={final ? null : error}
			noteTone="danger"
			onClose={close}
			systemBack={backOf(step, {
				final,
				go,
				onBackToPassword: backToPassword,
			})}
			title={t(TITLES[step])}
			visible={visible}
		>
			{/* The app's own toast is under this sheet, so what a step says shows in here. */}
			<ToastProvider inSheet>
				<ScrollView
					contentContainerStyle={{ gap: space[4], paddingBottom: space[4] }}
					keyboardShouldPersistTaps="handled"
					style={body}
				>
					<EnableBody
						busy={busy}
						code={code}
						error={error}
						final={final}
						go={go}
						keyActions={keyActions}
						keySaved={keySaved}
						keyText={keyText}
						next={{ value: next, again, set: setNext, setAgain }}
						noEmail={noEmail}
						notReady={notReady}
						onType={(i, v) => {
							setTyped((was) => (i === 0 ? [v, was[1]] : [was[0], v]));
							setWrong([false, false]);
						}}
						pair={pair}
						password={password}
						setCode={setCode}
						setPassword={setPassword}
						step={step}
						twoFactor={twoFactor}
						typed={typed}
						wrong={wrong}
					/>
				</ScrollView>
			</ToastProvider>
		</Sheet>
	);
}
