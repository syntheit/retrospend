"use client";

import { isUnheard } from "@retrospend/domain/save-outcome";
import { useTranslations } from "next-intl";
import { useRef, useState } from "react";
import { generateId } from "~/lib/id";
import { isIdTaken } from "~/lib/stale";

/**
 * A form that adds one row and has no edit of it. Every save of one opening
 * goes under one id, so the server stores one of them, whichever comes first:
 * a corrected amount is refused beside a first one that got no answer, and the
 * form ends on the first one with the words of the press that sent it.
 */
export function useNewRow() {
	const t = useTranslations("moved");
	const [id] = useState(generateId);
	/** What was sent and not answered, with its words. */
	const lost = useRef(new Map<string, string>());
	return {
		id,
		/** `words`: the toast of this save. No `answer` when it was stored by an earlier press. */
		async send<I extends object, T>(
			input: I,
			words: string,
			write: (row: I & { id: string }) => Promise<T>,
		): Promise<{ words: string; answer?: T }> {
			const said = JSON.stringify(input);
			try {
				return { words, answer: await write({ ...input, id }) };
			} catch (error) {
				if (isUnheard(error)) lost.current.set(said, words);
				const [first, ...others] = lost.current;
				// Of two that got no answer nobody can say which one is there.
				if (!isIdTaken(error) || !first || others.length > 0) throw error;
				const [sent, itsWords] = first;
				return {
					words: sent === said ? itsWords : t("earlier", { words: itsWords }),
				};
			}
		},
	};
}
