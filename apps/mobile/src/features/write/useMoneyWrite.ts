import type { RetrospendClient } from "@retrospend/api-client";
import { isUnheard, type Unsure } from "@retrospend/domain/save-outcome";
import { useCallback, useEffect, useRef, useState } from "react";
import { newClientId } from "@/data/ids";
import { type Failed, failureOf, isTaken } from "@/lib/failure";
import { useAskAgain } from "@/lib/useAskAgain";
import {
	isKeyReused,
	notingClient,
	type SentWrite,
	storedAnswer,
} from "./sentWrite";
import { useUnsure } from "./useUnsure";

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
	/** Save may be pressed without a dry run: it looks for a write that got no answer, or sends the same one again. */
	canAsk: boolean;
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

/** A write that got no answer. */
interface Lost<W> {
	sent: SentWrite;
	bodyKey: string | null;
	/** Ends the press that sent it. */
	finish: (answer: W) => void;
}

/**
 * `input` is the exact request body (client ids included), or null while the
 * form is not complete. The preview follows every change of it; the write
 * uses the same body and `idempotencyKey`. The key belongs to the opening of
 * the sheet, not to the body: when a write got no answer and another amount is
 * sent, the server refuses the one that comes second. What the first one did is
 * asked of the server by that key (@retrospend/domain/save-outcome).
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
	/** What got no answer in this opening of the sheet, newest first. One of them at most is stored: they share the key. */
	const lost = useRef<Lost<W>[]>([]);
	useEffect(() => {
		if (!visible) lost.current = [];
	}, [visible]);
	const unsure = useUnsure<{ of: Lost<W>; answer: unknown } | null>({
		visible,
		read: async ({ signal }) => {
			const { api } = latest.current;
			for (const of of lost.current) {
				const found = api && (await storedAnswer(api, of.sent, signal));
				if (found) return { of, answer: found.answer };
			}
			return null;
		},
		settle: (found) => {
			if (!found) return false;
			lost.current = [];
			spentKeys.add(found.of.sent.key);
			found.of.finish(found.answer as W);
			return true;
		},
		onFailed: () => {
			// Said until something else is typed.
			failedKey.current = bodyKeyNow.current;
			setCommitFailed("error");
		},
	});
	// Also while it is on its way: it may be stored before it is answered.
	const isPaused =
		options.isUnsure === true ||
		unsure.state !== null ||
		(committing && options.onUnsure !== undefined);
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
					// One that got no answer has arrived since.
					if (isTaken(error) && lost.current.length > 0)
						return void unsure.run();
					setStatus(previewFailure(error));
					setAnsweredKey(bodyKey);
				});
		}, debounceMs);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [bodyKey, debounceMs, isPaused, asked]);

	const { run: lookForLost } = unsure;
	const unsureNow = useRef(unsure.state);
	unsureNow.current = unsure.state;
	const commit = useCallback(async (): Promise<W | null> => {
		const { input, idempotencyKey, write, api = null } = latest.current;
		if (busy.current) return null;
		if (unsureNow.current) {
			if (unsureNow.current === "waiting") void lookForLost();
			return null;
		}
		if (input === null || idempotencyKey === null) return null;
		const noted: { sent: SentWrite | null } = { sent: null };
		busy.current = true;
		sent.current = JSON.stringify(input);
		failedKey.current = bodyKeyNow.current;
		setCommitting(true);
		setCommitFailed(false);
		try {
			const answer = await write(
				input,
				idempotencyKey,
				api &&
					notingClient(api, (one) => {
						noted.sent = one;
					}),
			);
			// The write is done: its key must never be sent for another one.
			spentKeys.add(idempotencyKey);
			lost.current = [];
			return answer;
		} catch (error) {
			if (error instanceof NotSent) {
				if (!(error instanceof WriteKept)) setCommitFailed("error");
				return null;
			}
			const { onUnsure, isUnsure } = latest.current;
			const { sent } = noted;
			if (onUnsure && (isUnsure || isUnheard(error))) onUnsure();
			else if (!onUnsure && sent && isUnheard(error)) {
				const bodyKey = bodyKeyNow.current;
				const found = new Promise<W>((finish) => {
					lost.current = [{ sent, bodyKey, finish }, ...lost.current];
				});
				void lookForLost();
				return found;
			} else if (isKeyReused(error) && lost.current.length > 0)
				void lookForLost();
			else setCommitFailed(failureOf(error));
			return null;
		} finally {
			busy.current = false;
			setCommitting(false);
		}
	}, [lookForLost]);

	const fresh = bodyKey !== null && answeredKey === bodyKey;
	return {
		preview: fresh ? preview : null,
		status: bodyKey === null ? "idle" : fresh ? status : "loading",
		committing: committing || unsure.state === "checking",
		commitFailed,
		commit,
		isSent: input !== null && sent.current === JSON.stringify(input),
		unsure: unsure.state,
		canAsk:
			unsure.state === "waiting" ||
			(unsure.state === null &&
				lost.current.some((one) => one.bodyKey === bodyKey)),
	};
}

/**
 * One id per name for as long as `of` is the same, which names the thing the
 * write is about and never what the person types: a corrected amount keeps the
 * id, so the server refuses it beside a first one that got no answer. Another
 * opening of the sheet is another write (`openingOf`). A confirmed write
 * retires its ids by itself (see `spentKeys`).
 */
export function useWriteIds(of: string | null) {
	const state = useRef({ of: "", ids: new Map<string, string>() });
	if (of !== null && state.current.of !== of) {
		state.current = { of, ids: new Map() };
	}
	const idFor = useCallback((name: string): string => {
		const { ids } = state.current;
		// All of them: a row under the write's key has an id of its own.
		if ([...ids.values()].some((id) => spentKeys.has(id))) ids.clear();
		const known = ids.get(name);
		if (known) return known;
		const made = newClientId();
		state.current.ids.set(name, made);
		return made;
	}, []);
	const reset = useCallback(() => {
		state.current = { of: "", ids: new Map() };
	}, []);
	return { idFor, reset };
}

/** What `useWriteIds` is given by a sheet that stays mounted while it is closed. */
export const openingOf = (visible: boolean): string =>
	visible ? "open" : "closed";
