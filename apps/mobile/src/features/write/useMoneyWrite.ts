import type { RetrospendClient } from "@retrospend/api-client";
import { isUnheard, type Unsure } from "@retrospend/domain/save-outcome";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Failed, failureOf, isTaken } from "@/lib/failure";
import { useAskAgain } from "@/lib/useAskAgain";
import { useSentWrite } from "./useSentWrite";
import { spendKey } from "./writeKeys";

// The shape of every money write on the phone (R30, R15): the server's dry
// run of the exact body shows what changes and what does not, Save stays off
// until it is in, the write carries one idempotency key per request body, and
// the answer ends in an Undo toast. Nothing here knows a figure.

/** `refused`: the server answered that this body can not be done (a 4xx), so retrying the same thing is pointless. */
export type PreviewStatus =
	| "idle"
	| "loading"
	| "ready"
	| "failed"
	| "busy"
	| "unread"
	| "refused";

function isRefusal(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status === "number" && status >= 400 && status < 500;
}

function previewFailure(error: unknown): PreviewStatus {
	const failure = failureOf(error);
	if (failure !== "error") return failure;
	return isRefusal(error) ? "refused" : "failed";
}

/** Thrown by a `write` that the phone itself refused: nothing was sent. */
export class NotSent extends Error {}

/**
 * Thrown by a `write` that made no write and said why itself, in the sheet
 * (the device answered busy, blocked or refused). The sheet stays open with
 * the draft, no generic error shows, and the key is not spent.
 */
export class WriteKept extends NotSent {
	constructor() {
		super("The write was not made");
		this.name = "WriteKept";
	}
}

export interface MoneyWrite<P, W> {
	preview: P | null;
	status: PreviewStatus;
	committing: boolean;
	commitFailed: Failed;
	/**
	 * Sends the write; null when it did not go through (the sheet stays open).
	 * After one that got no answer it says nothing until that write is found,
	 * which may be never; so a sheet ends on the write it finds with the words
	 * of that press, whatever was typed since.
	 */
	commit: () => Promise<W | null>;
	/** The body on the screen is the one that was sent last, so `commit` replays it. */
	isSent: boolean;
	/** Nobody can tell how a write went: it is looked for before anything else is sent. */
	unsure: Unsure;
	/** Save may be pressed without a dry run (`useSentWrite`). */
	canAsk: boolean;
	/** The toast of a write that is done, which says so when it is not the one typed last. */
	wordsOf: (words: string) => string;
}

const PREVIEW_DEBOUNCE_MS = 250;

/**
 * `input` is the exact request body (client ids included), or null while the
 * form is not complete. The preview follows every change of it; the write
 * uses the same body and `idempotencyKey`, which stays the same when another
 * amount is typed (`useSentWrite`).
 */
export function useMoneyWrite<I, P, W>(options: {
	input: I | null;
	idempotencyKey: string | null;
	/** The client `write` sends with. Without one, a write with no answer has only failed. */
	api?: RetrospendClient | null;
	/** False while the sheet is closed. */
	visible?: boolean;
	preview: (input: I) => Promise<P>;
	write: (
		input: I,
		idempotencyKey: string,
		client: RetrospendClient | null,
	) => Promise<W>;
	debounceMs?: number;
	/**
	 * What else the dry run depends on besides the body (the phone's device
	 * writes on or off): the preview is asked again when it changes, and the
	 * answer of the old one is not this one's.
	 */
	previewKey?: string;
	/**
	 * For a sheet that reads its row instead: nobody can tell how a write went
	 * (useUnsure.ts). Until the sheet knows, `isUnsure` stops the dry run, which
	 * that very write could make the server refuse, and a replay that fails says
	 * nothing about the write before it.
	 */
	onUnsure?: () => void;
	isUnsure?: boolean;
}): MoneyWrite<P, W> {
	const {
		input,
		visible = true,
		debounceMs = PREVIEW_DEBOUNCE_MS,
		previewKey = "",
	} = options;
	const latest = useRef(options);
	latest.current = options;
	const [preview, setPreview] = useState<P | null>(null);
	const [status, setStatus] = useState<PreviewStatus>("idle");
	// The body the state above answered. The effect that fetches runs after the
	// render in which the body changed, so for that frame the old answer is not
	// this body's and must not read as ready.
	const [answeredKey, setAnsweredKey] = useState<string | null>(null);
	const [committing, setCommitting] = useState(false);
	const [commitFailed, setCommitFailed] = useState<Failed>(false);
	const busy = useRef(false);
	const sent = useRef<string | null>(null);
	/** The body on the screen when a write last failed. */
	const failedKey = useRef<string | null>(null);
	const bodyKey =
		input === null ? null : `${JSON.stringify(input)}|${previewKey}`;
	const bodyKeyNow = useRef(bodyKey);
	bodyKeyNow.current = bodyKey;
	const { unsure, isAsking, send, look, hasLost, canAsk, wordsOf } =
		useSentWrite({
			api: options.api,
			visible,
			typed: bodyKey,
			onFailed: () => {
				// Said until something else is typed.
				failedKey.current = bodyKeyNow.current;
				setCommitFailed("error");
			},
		});
	// Also while it is on its way: it may be stored before it is answered.
	const isPaused =
		options.isUnsure === true ||
		unsure !== null ||
		(committing && options.onUnsure !== undefined);
	const asked = useAskAgain(
		!isPaused && status === "busy" && answeredKey === bodyKey,
		undefined,
		bodyKey,
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: `bodyKey` stands for the body, `asked` asks again
	useEffect(() => {
		if (isPaused) return;
		setPreview(null);
		// What a save failed with stays said until something else is typed.
		if (failedKey.current !== bodyKey) setCommitFailed(false);
		const body = latest.current.input;
		if (body === null) {
			setStatus("idle");
			return;
		}
		setStatus("loading");
		setAnsweredKey(null);
		let cancelled = false;
		const timer = setTimeout(() => {
			latest.current
				.preview(body)
				.then((result) => {
					if (cancelled) return;
					setPreview(result);
					setStatus("ready");
					setAnsweredKey(bodyKey);
				})
				.catch((error: unknown) => {
					if (cancelled) return;
					// One that got no answer has arrived since.
					if (isTaken(error) && hasLost()) return void look();
					setStatus(previewFailure(error));
					setAnsweredKey(bodyKey);
				});
		}, debounceMs);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [bodyKey, debounceMs, isPaused, asked]);

	const commit = useCallback(async (): Promise<W | null> => {
		const { input, idempotencyKey, write, onUnsure, isUnsure } = latest.current;
		if (busy.current || isAsking()) return null;
		if (input === null || idempotencyKey === null) return null;
		busy.current = true;
		sent.current = JSON.stringify(input);
		failedKey.current = bodyKeyNow.current;
		setCommitting(true);
		setCommitFailed(false);
		try {
			if (onUnsure) {
				const answer = await write(input, idempotencyKey, null);
				spendKey(idempotencyKey);
				return answer;
			}
			const end = await send(idempotencyKey, (client) =>
				write(input, idempotencyKey, client),
			);
			return end && ("later" in end ? end.later : end.answer);
		} catch (error) {
			if (error instanceof NotSent) {
				if (!(error instanceof WriteKept)) setCommitFailed("error");
			} else if (onUnsure && (isUnsure || isUnheard(error))) onUnsure();
			else setCommitFailed(failureOf(error));
			return null;
		} finally {
			busy.current = false;
			setCommitting(false);
		}
	}, [isAsking, send]);

	const fresh = bodyKey !== null && answeredKey === bodyKey;
	return {
		preview: fresh ? preview : null,
		status: bodyKey === null ? "idle" : fresh ? status : "loading",
		committing: committing || unsure === "checking",
		commitFailed,
		commit,
		isSent: input !== null && sent.current === JSON.stringify(input),
		unsure,
		canAsk,
		wordsOf,
	};
}
