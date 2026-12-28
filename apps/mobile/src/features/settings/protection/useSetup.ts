import {
	type EnableCallbacks,
	type EnableDraft,
	type FailureCode,
	failureCode,
	isFinalFailure,
	pickConfirmGroups,
	randomBelow,
} from "@retrospend/crypto/client";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { getPrimitives } from "@/crypto/native";
import { confirmMatches } from "./KeySteps";
import { useEnableLifecycle } from "./useEnableLifecycle";
import { useKeyActions } from "./useKeyActions";

/** The screens before protection goes on, in the order the person meets them; `features` is a look aside from the first. */
export type SetupStep =
	| "what"
	| "features"
	| "saveKey"
	| "confirmKey"
	| "password";

type Pair = readonly [number, number];
type Failed = { code: FailureCode; detail?: string };

const BLANK = {
	step: "what" as SetupStep,
	next: "",
	again: "",
	current: "",
	code: "",
	keyText: null as string | null,
	/** The key left the screen: copied, saved to a file, or written down. */
	isTaken: false,
	pair: null as Pair | null,
	typed: ["", ""] as readonly [string, string],
	wrong: [false, false] as readonly [boolean, boolean],
	busy: false,
	/** Saving the key to a file or the clipboard failed. */
	actionError: null as string | null,
	failed: null as Failed | null,
	/** The password was changed in this opening of the sheet. */
	isSaved: false,
};
export type SetupState = typeof BLANK;
/** The fields a person types their passwords and the code into. */
export type SetupFields = Pick<
	SetupState,
	"next" | "again" | "current" | "code"
>;

/** What a draft leaves open when the person stops here. */
export type LeftOpen = "nothing" | "key" | "maybe";

/** The default draw: the primitives' random bytes, unbiased (randomBelow). */
async function drawWith(): Promise<(below: number) => number> {
	const p = await getPrimitives();
	return (below) => randomBelow(p, below);
}

/**
 * The keys and the new password, from the recovery key on screen to the server
 * having both. Nothing typed or made stays in a closed sheet, and nothing on
 * the account changes before `save`. The making, the sending and the read-back
 * are the callbacks' (auth/enable.ts).
 */
export function useSetup({
	open,
	account,
	callbacks,
	random,
}: {
	open: boolean;
	/** The account's email, written into the saved key file. */
	account: string;
	/** Made once for each opening: they know only the drafts they made, and signing in refreshes the profile under the sheet. */
	callbacks: () => EnableCallbacks;
	/** Tests only: the choice of which two groups to ask for. */
	random?: (below: number) => number;
}) {
	const [state, setState] = useState<SetupState>(BLANK);
	const patch = (next: Partial<SetupState>) =>
		setState((now) => ({ ...now, ...next }));
	const made = useRef<EnableCallbacks | null>(null);
	const calls = () => {
		made.current ??= callbacks();
		return made.current;
	};
	// Moves when the sheet closes, so a copy or save started before is stale.
	const session = useRef(0);
	// The controller owns what a closed sheet leaves behind: the draft's wipe,
	// the running flag, and what a job that outlives the sheet may do.
	const life = useEnableLifecycle<EnableDraft>({
		open,
		reset: () => {
			session.current += 1;
			made.current = null;
			setState(BLANK);
		},
	});
	useEffect(() => {
		if (!open) return;
		const app = AppState.addEventListener("change", (next) => {
			// A sign-in secret is kept for the next try, and never in the background.
			if (next === "background") life.draft?.forgetSecrets();
		});
		return () => app.remove();
	}, [open, life]);
	const keyActions = useKeyActions({
		keyText: state.keyText,
		account,
		setError: (actionError) => patch({ actionError }),
		session,
	});
	const taking = (run: () => Promise<string | null>) => async () => {
		const words = await run();
		if (words) patch({ isTaken: true });
		return words;
	};

	const go = (step: SetupStep) =>
		patch({ step, failed: null, actionError: null });
	const fail = (error: unknown) =>
		patch({
			busy: false,
			failed: {
				code: failureCode(error),
				detail: (error as { detail?: string } | null)?.detail,
			},
		});

	async function newKeys() {
		if (life.running) return;
		patch({ busy: true, failed: null });
		const out = await life.makeDraft(() => calls().makeKeys());
		// Late: the sheet closed meanwhile; the controller wiped what was made.
		if (out.status === "late" || out.status === "ignored") return;
		if (out.status === "failed") return fail(out.error);
		setState((now) => ({
			...BLANK,
			current: now.current,
			step: "saveKey",
			keyText: out.value.keyText,
		}));
	}

	return {
		state,
		/** Typing changes what the last refusal was about. */
		type: (fields: Partial<SetupFields>) => patch({ ...fields, failed: null }),
		go,
		/** To the recovery key: the one there is, or new ones. */
		start: async () => (life.draft ? go("saveKey") : newKeys()),
		/** New keys for another password, once these were sent with one. */
		newKeys,
		copy: taking(keyActions.copy),
		saveFile: taking(keyActions.save),
		async confirmGroups() {
			// Back from the confirm step draws two new groups (K0 decision 1).
			const draw = random ?? (await drawWith());
			setState((now) => ({
				...now,
				isTaken: true,
				pair: pickConfirmGroups(draw, now.pair ?? undefined),
				typed: BLANK.typed,
				wrong: BLANK.wrong,
				step: "confirmKey",
				actionError: null,
			}));
		},
		typeGroup(index: 0 | 1, value: string) {
			const [a, b] = state.typed;
			patch({
				typed: index === 0 ? [value, b] : [a, value],
				wrong: BLANK.wrong,
			});
		},
		checkGroups() {
			if (!state.keyText || !state.pair) return;
			const [a, b] = confirmMatches(state.keyText, state.pair, state.typed);
			patch({ wrong: [!a, !b], ...(a && b && { step: "password" }) });
		},
		/** The new password replaces the old one here. Whether the server has it, with the keys, read back. */
		async save(twoFactor: boolean): Promise<boolean> {
			const draft = life.draft;
			// No draft: nothing to save (fails closed).
			if (life.running || !draft) return false;
			patch({ busy: true, failed: null });
			const { next, current, code } = state;
			const out = await life.run(() =>
				calls().save(draft, { next, current, code: twoFactor ? code : null }),
			);
			if (out.status === "late" || out.status === "ignored") return false;
			if (out.status === "failed") {
				fail(out.error);
				return false;
			}
			// Nothing on the sheet needs the key or a password again.
			setState({ ...BLANK, isSaved: true });
			return true;
		},
		/** The secret for the turn-on once more, without a question. False: the person types the password. */
		prove: () => life.draft?.prove() ?? false,
		/** The turn-on is over, or it was refused for this very secret. */
		forgetSecrets: () => life.draft?.forgetSecrets(),
		/** These keys went out with a password, so it stays; another one takes new keys. */
		isFixed: life.draft?.hasLeft() ?? false,
		mayBeStored: life.draft?.mayBeStored() ?? false,
		/** What there is to say before the sheet closes on a draft; null when nothing would be lost. */
		leftOpen(): LeftOpen | null {
			if (!life.draft || state.isSaved) return null;
			if (state.failed && isFinalFailure(state.failed.code)) return null;
			if (life.draft.mayBeStored()) return "maybe";
			return state.isTaken ? "key" : "nothing";
		},
		canClose: () => life.canClose(),
		closed: () => life.closed(),
	};
}
export type Setup = ReturnType<typeof useSetup>;
