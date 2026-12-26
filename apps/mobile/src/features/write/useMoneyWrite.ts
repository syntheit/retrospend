import { isUnheard } from "@retrospend/domain/save-outcome";
import { useCallback, useEffect, useRef, useState } from "react";
import { newClientId } from "@/data/ids";
import { type Failed, failureOf } from "@/lib/failure";
import { useAskAgain } from "@/lib/useAskAgain";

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
	/** Sends the write; null when it did not go through (the sheet stays open). */
	commit: () => Promise<W | null>;
	/** The body on the screen is the one that was sent last, so `commit` replays it. */
	isSent: boolean;
}

const PREVIEW_DEBOUNCE_MS = 250;

/**
 * Keys of writes the server confirmed. The server replays a key for a day, so
 * a sheet that stays mounted (write, Undo, open again, Save) must not send the
 * same one again: it would get the first answer back and change nothing. A key
 * the write failed with is not here, so a retry still replays.
 */
const spentKeys = new Set<string>();

/** For a write that is not a `useMoneyWrite`: its key is spent once the server confirmed it. */
export function spendKey(key: string): void {
	spentKeys.add(key);
}

/**
 * `input` is the exact request body (client ids included), or null while the
 * form is not complete. The preview follows every change of it; the write
 * uses the same body and `idempotencyKey`, so a retry after a dropped
 * connection replays the first answer instead of writing twice.
 */
export function useMoneyWrite<I, P, W>(options: {
	input: I | null;
	idempotencyKey: string | null;
	preview: (input: I) => Promise<P>;
	write: (input: I, idempotencyKey: string) => Promise<W>;
	debounceMs?: number;
	/**
	 * What else the dry run depends on besides the body (the phone's device
	 * writes on or off): the preview is asked again when it changes, and the
	 * answer of the old one is not this one's.
	 */
	previewKey?: string;
	/**
	 * For a sheet that can read its row again: nobody can tell how a write went
	 * (useUnsure.ts). Until the sheet knows, `isUnsure` stops the dry run, which
	 * that very write could make the server refuse, and a replay that fails says
	 * nothing about the write before it.
	 */
	onUnsure?: () => void;
	isUnsure?: boolean;
}): MoneyWrite<P, W> {
	const { input, debounceMs = PREVIEW_DEBOUNCE_MS, previewKey = "" } = options;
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
	// Also while it is on its way: it may be stored before it is answered.
	const isPaused =
		options.isUnsure === true || (committing && options.onUnsure !== undefined);
	const bodyKey =
		input === null ? null : `${JSON.stringify(input)}|${previewKey}`;
	const asked = useAskAgain(
		!isPaused && status === "busy" && answeredKey === bodyKey,
		undefined,
		bodyKey,
	);
	const bodyKeyNow = useRef(bodyKey);
	bodyKeyNow.current = bodyKey;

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
		const { input, idempotencyKey, write } = latest.current;
		if (input === null || idempotencyKey === null || busy.current) return null;
		busy.current = true;
		sent.current = JSON.stringify(input);
		failedKey.current = bodyKeyNow.current;
		setCommitting(true);
		setCommitFailed(false);
		try {
			const answer = await write(input, idempotencyKey);
			// The write is done: its key must never be sent for another one.
			spentKeys.add(idempotencyKey);
			return answer;
		} catch (error) {
			if (error instanceof NotSent) {
				if (!(error instanceof WriteKept)) setCommitFailed("error");
				return null;
			}
			const { onUnsure, isUnsure } = latest.current;
			if (onUnsure && (isUnsure || isUnheard(error))) onUnsure();
			else setCommitFailed(failureOf(error));
			return null;
		} finally {
			busy.current = false;
			setCommitting(false);
		}
	}, []);

	const fresh = bodyKey !== null && answeredKey === bodyKey;
	return {
		preview: fresh ? preview : null,
		status: bodyKey === null ? "idle" : fresh ? status : "loading",
		committing,
		commitFailed,
		commit,
		isSent: input !== null && sent.current === JSON.stringify(input),
	};
}

/**
 * One id per name for as long as the request body is the same: the same body
 * sent again is the same write (a replay), a changed body is a different one.
 * Call `reset` when a sheet opens so a second opening never reuses an id. A
 * confirmed write retires its ids by itself (see `spentKeys`).
 */
export function useWriteIds(bodyKey: string | null) {
	const state = useRef({ body: "", ids: new Map<string, string>() });
	if (bodyKey !== null && state.current.body !== bodyKey) {
		state.current = { body: bodyKey, ids: new Map() };
	}
	const idFor = useCallback((name: string): string => {
		const known = state.current.ids.get(name);
		if (known && !spentKeys.has(known)) return known;
		const made = newClientId();
		state.current.ids.set(name, made);
		return made;
	}, []);
	const reset = useCallback(() => {
		state.current = { body: "", ids: new Map() };
	}, []);
	return { idFor, reset };
}
