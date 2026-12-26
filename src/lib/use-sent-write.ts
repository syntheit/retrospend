"use client";

import { keyAnswerOf } from "@retrospend/api-client/key-answer";
import {
	isUnheard,
	readInTime,
	readUntilKnown,
	type Unsure,
} from "@retrospend/domain/save-outcome";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "~/components/ui/toast";
import { generateId } from "~/lib/id";
import { api } from "~/trpc/react";

/** How long before a write the server is still busy with is asked about again. */
const STILL_WRITING_MS = 1_000;
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** What a press of Save says once it is stored. Of a press that is found nothing came back, so its Undo is made of what was sent. */
export interface Press {
	words: string;
	undo?: () => Promise<unknown>;
}

/** A tRPC mutation made with `options` of `useSentWrite`, so that it carries the key. */
export interface KeyedMutation<I, R> {
	mutateAsync: (input: I) => Promise<R>;
	trpc: { path: string };
}

/** A press that got no answer. */
interface Lost {
	key: string;
	path: string;
	input: unknown;
	typed: string;
	press: Press;
}

/**
 * The one way a money sheet of the web sends a write that has no row to read
 * again. The key belongs to the opening of the sheet and not to what is typed,
 * so of all that is sent in it the server stores one, whichever comes first and
 * whichever of the sheet's writes it is. After a press that got no answer the
 * server is asked by the key what it did (@retrospend/domain/save-outcome); the
 * sheet ends on the press that is found, with the words and the Undo of it.
 */
export function useSentWrite({
	isOpen = true,
	typed,
	onStored,
}: {
	/** For a sheet that stays mounted while it is closed. */
	isOpen?: boolean;
	/** What the person has on the sheet now, without what the server moves by itself. */
	typed: unknown;
	/** A press that got no answer is stored: say so, and end the sheet. */
	onStored: (press: Press) => void;
}) {
	const t = useTranslations("moved");
	const tSheet = useTranslations("overlays.sheet");
	const toast = useToast();
	const router = useRouter();
	const utils = api.useUtils();
	const [key, setKey] = useState(generateId);
	const [unsure, setUnsure] = useState<Unsure>(null);
	/** Newest first. One of them at most is stored: they share the key. */
	const lost = useRef<Lost[]>([]);
	/** The state as the last call left it, before React has drawn it. */
	const now = useRef<Unsure>(null);
	/** A press got no answer while a question was open, which may not have asked for it. */
	const isLookDue = useRef(false);
	/** Which opening this is; an answer to an earlier one is nobody's. */
	const opening = useRef(0);
	const set = (state: Unsure) => {
		now.current = state;
		setUnsure(state);
	};
	const readAgain = () => {
		void utils.invalidate();
		router.refresh();
	};

	const source = () => {
		let request = new AbortController();
		return {
			/** The press that is stored; null while the server knows of none. */
			read: async (): Promise<Lost | null> => {
				request = new AbortController();
				const { signal } = request;
				for (const one of lost.current) {
					const { key, path, input } = one;
					for (;;) {
						const { is } = await utils.client.writes.ask.mutate(
							{ key, path, input },
							{ signal },
						);
						if (is === "unkept") return one;
						if (is !== "running") break;
						if (signal.aborted) throw new Error("It is still being written");
						await wait(STILL_WRITING_MS);
					}
				}
				return null;
			},
			cancel: () => request.abort(),
			wait,
		};
	};
	const settle = (found: Lost | null): boolean => {
		if (!found) return false;
		const { typed, onStored } = latest.current;
		const { press } = found;
		lost.current = [];
		setKey(generateId());
		readAgain();
		onStored(
			typed === found.typed
				? press
				: { ...press, words: t("earlier", { words: press.words }) },
		);
		return true;
	};
	/** `isOnce`: for a refusal, which needs no words of its own when nothing is found. */
	const look = async (isOnce = false) => {
		if (now.current === "checking") {
			if (!isOnce) isLookDue.current = true;
			return;
		}
		isLookDue.current = false;
		const mine = opening.current;
		const isHere = () => opening.current === mine;
		set("checking");
		const once = async () => {
			const answer = await readInTime(source());
			if (!isHere()) return null;
			return !answer ? "waiting" : settle(answer.row) ? "known" : "quiet";
		};
		const untilKnown = () =>
			readUntilKnown({ ...source(), settle, isOpen: isHere });
		let end = isOnce ? await once() : await untilKnown();
		while (isLookDue.current && (end === "quiet" || end === "old")) {
			isLookDue.current = false;
			end = await untilKnown();
		}
		if (end === null) return;
		set(end === "waiting" ? end : null);
		if (end === "old") toast.failed(tSheet("failed"));
	};
	const latest = useRef({ typed: "", onStored, look, readAgain });
	latest.current = {
		typed: JSON.stringify(typed),
		onStored,
		look,
		readAgain,
	};

	useEffect(() => {
		if (!isOpen) return;
		return () => {
			opening.current += 1;
			// Left without knowing: the page behind shows it if it is there.
			if (lost.current.length > 0) latest.current.readAgain();
			lost.current = [];
			now.current = null;
			setUnsure(null);
			setKey(generateId());
		};
	}, [isOpen]);
	useEffect(() => {
		if (unsure !== "waiting") return;
		const retry = () => void latest.current.look();
		window.addEventListener("online", retry);
		return () => window.removeEventListener("online", retry);
	}, [unsure]);

	return {
		/** For `useMutation(options)` of every write of the sheet. */
		options: useMemo(
			() => ({ trpc: { context: { idempotencyKey: key } } }),
			[key],
		),
		/** Nobody can tell how a press ended: it is looked for before anything else is sent. */
		unsure,
		/** At a press of Save: true while nobody can tell how the last one ended, which is then asked again. */
		isAsking: (): boolean => {
			if (now.current === "waiting") void look();
			return now.current !== null;
		},
		/**
		 * At a dry run that says no: a press that got no answer may have landed
		 * since and be why (a debt that is paid), so it is asked about once.
		 */
		refused: (error?: unknown) => {
			if (lost.current.length > 0 && !(error && isUnheard(error)))
				void look(true);
		},
		/** Null when nobody can tell, or an earlier press took its place: that is looked for. Rejects when it was refused. */
		async send<I, R>(
			write: KeyedMutation<I, R>,
			input: I,
			press: Press,
		): Promise<{ answer: R } | null> {
			const { path } = write.trpc;
			const { typed } = latest.current;
			try {
				const answer = await write.mutateAsync(input);
				// It is done: another save of this sheet is another write.
				lost.current = [];
				setKey(generateId());
				return { answer };
			} catch (error) {
				const said = keyAnswerOf(error)?.is;
				if (isUnheard(error) || said === "unkept")
					lost.current = [{ key, path, input, typed, press }, ...lost.current];
				else if (said !== "reused" || lost.current.length === 0) throw error;
				void look();
				return null;
			}
		},
	};
}

export type SentWrite = ReturnType<typeof useSentWrite>;
