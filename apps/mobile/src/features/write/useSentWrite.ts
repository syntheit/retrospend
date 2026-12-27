import type { RetrospendClient } from "@retrospend/api-client";
import type { KeyedWrite } from "@retrospend/api-client/key-answer";
import { isUnheard, type Unsure } from "@retrospend/domain/save-outcome";
import { useCallback, useEffect, useRef } from "react";
import { useTranslations } from "use-intl";
import { announceEntryChange } from "@/features/entry/events";
import { isRefusal } from "@/lib/failure";
import {
	isKeyUsed,
	notingClient,
	storedAnswer,
	type Unkept,
} from "./sentWrite";
import { useUnsure } from "./useUnsure";
import { spendKey } from "./writeKeys";

/** A write that got no answer. */
interface Lost {
	sent: KeyedWrite;
	typed: string | null;
	/** Ends the press that sent it. */
	finish: (answer: unknown) => void;
}

/** How a write ended: its answer, or the one it gets once it is found, which may be never. */
export type Sent<W> = { answer: W } | { later: Promise<W | Unkept> };

/**
 * The one way a form sends money that has no row to read again. The key belongs
 * to the opening of the form and not to what is typed (`useWriteIds`), so of all
 * that is sent in it the server stores one: another amount under the same key is
 * refused, whichever comes first. After a write that got no answer the server is
 * asked by that key what it did (@retrospend/domain/save-outcome), and the form
 * ends on the write that is found, with the words of the press that sent it.
 * When the server could not be asked, a press of Save with the same form asks
 * once and, when nothing is stored under the key, sends the same write under it
 * again, so the server still stores it once however late the first arrives.
 */
export function useSentWrite({
	api,
	visible = true,
	typed,
	onFailed,
}: {
	/** Without one, a write with no answer has only failed. */
	api: RetrospendClient | null | undefined;
	/** False while the sheet is closed; one that is not mounted then leaves it out. */
	visible?: boolean;
	/** What is on the form now. */
	typed: string | null;
	/** No write was found: say that it failed. */
	onFailed: () => void;
}) {
	const t = useTranslations("moved");
	/** Newest first. One of them at most is stored: they share the key. */
	const lost = useRef<Lost[]>([]);
	const isEarlier = useRef(false);
	const latest = useRef({ api, typed, onFailed });
	latest.current = { api, typed, onFailed };
	/** Which opening of the sheet this is; 0 while it is closed. */
	const opening = useRef({ now: 0, last: 0 });
	useEffect(() => {
		if (!visible) return;
		opening.current.now = ++opening.current.last;
		isEarlier.current = false;
		// An opening starts clean.
		lost.current = [];
		return () => {
			opening.current.now = 0;
			// Left without knowing: the screen behind reads again, and shows it if it is there.
			if (lost.current.length > 0) announceEntryChange();
			lost.current = [];
		};
	}, [visible]);

	type Found = { of: Lost; answer: unknown } | null;
	const settle = (found: Found): boolean => {
		if (!found) return false;
		// On a slow line two questions, or a question and Save, find the same write:
		// the form ends on it once.
		if (!lost.current.includes(found.of)) return true;
		lost.current = [];
		spendKey(found.of.sent.key);
		isEarlier.current = found.of.typed !== latest.current.typed;
		found.of.finish(found.answer);
		return true;
	};
	const {
		state,
		run: look,
		reread,
		hold,
	} = useUnsure<Found>({
		visible,
		read: async ({ signal }) => {
			const { api } = latest.current;
			for (const of of lost.current) {
				const found = api && (await storedAnswer(api, of.sent, signal));
				if (found) return { of, answer: found.answer };
			}
			return null;
		},
		settle,
		onFailed: () => latest.current.onFailed(),
	});
	const asks = useRef({ settle, reread });
	asks.current = { settle, reread };
	const stateNow = useRef<Unsure>(state);
	stateNow.current = state;

	/**
	 * At a press of Save: true while nobody can tell how the last one ended,
	 * which is then asked again. Not for the same write once it could not be
	 * asked about: `send` asks, and sends it again.
	 */
	const isAsking = useCallback((): boolean => {
		if (stateNow.current !== "waiting") return stateNow.current !== null;
		const { typed } = latest.current;
		if (lost.current.some((one) => one.typed === typed)) return false;
		void look();
		return true;
	}, [look]);
	/**
	 * At a dry run that failed: whether that is for the form to say. A write that
	 * got no answer may have landed since and be why it was refused, by the id it
	 * holds or by what it left (a debt that is paid, an envelope that is empty), so
	 * it is asked about once, whatever the refusal says; found, the form ends on it.
	 */
	const isOwnRefusal = useCallback(
		async (error: unknown): Promise<boolean> => {
			if (lost.current.length === 0 || !isRefusal(error)) return true;
			let isFound = false;
			const isAnswered = await asks.current.reread((found) => {
				isFound = asks.current.settle(found);
			});
			// Nobody can tell again: it is looked for as after a save.
			if (!isAnswered) void look();
			return isAnswered && !isFound;
		},
		[look],
	);
	/** Null when an earlier one took its place, which is then looked for. Rejects when it was refused. */
	const send = useCallback(
		async <W>(
			key: string,
			write: (client: RetrospendClient | null) => Promise<W>,
		): Promise<Sent<W> | null> => {
			isEarlier.current = false;
			// What the form held at the press, which is what `write` sends.
			const { typed } = latest.current;
			const pressedIn = opening.current.now;
			/** The sheet it was pressed in was left: nothing of it is this one's. */
			const isLeft = () => opening.current.now !== pressedIn;
			const isAgain = stateNow.current === "waiting";
			if (isAgain) {
				hold("checking");
				let isFound = false;
				const isAnswered = await asks.current.reread((found) => {
					isFound = asks.current.settle(found);
				});
				// Nothing is sent for a sheet that was left meanwhile, nor for a
				// form that was changed: it stays open on what is typed now.
				const isEdited = latest.current.typed !== typed;
				if (!isFound && !isAnswered && !isLeft()) {
					// Still nobody can tell, and it stays said.
					if (isEdited) hold("waiting");
					else void look();
				} else if (isFound || isLeft() || isEdited) hold(null);
				if (isFound || !isAnswered || isLeft() || isEdited) return null;
			}
			const answered = () => {
				if (isAgain) hold(null);
			};
			const { api = null } = latest.current;
			const noted: { sent: KeyedWrite | null } = { sent: null };
			const client =
				api &&
				notingClient(api, (one) => {
					noted.sent = one;
				});
			try {
				const answer = await write(client);
				// It is done: its key must never be sent for another one.
				spendKey(key);
				lost.current = [];
				answered();
				return { answer };
			} catch (error) {
				answered();
				const { sent } = noted;
				if (sent && isUnheard(error)) {
					if (isLeft()) {
						// It may be stored: the screen behind reads again.
						announceEntryChange();
						return null;
					}
					const later = new Promise<W | Unkept>((finish) => {
						const one = { sent, typed, finish: finish as Lost["finish"] };
						lost.current = [one, ...lost.current];
					});
					void look();
					return { later };
				}
				if (!isKeyUsed(error) || lost.current.length === 0) throw error;
				void look();
				return null;
			}
		},
		[look, hold],
	);

	return {
		/** Nobody can tell how a write went: it is looked for before anything else is sent. */
		unsure: state,
		isAsking,
		send,
		isOwnRefusal,
		/** Save may be pressed without a dry run: it looks for a write that got no answer, or sends the same one again. */
		canAsk:
			state === "waiting" ||
			(state === null && lost.current.some((one) => one.typed === typed)),
		/** The words of a write that is done; they add that it is not what was typed last when it is an earlier one. */
		wordsOf: useCallback(
			(words: string): string =>
				isEarlier.current ? t("earlier", { words }) : words,
			[t],
		),
	};
}
