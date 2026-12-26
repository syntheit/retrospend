"use client";

import { useEffect, useRef, useState } from "react";
import type { ExpenseDraft } from "./draft";
import {
	type DraftField,
	differs,
	rebaseDraft,
	wentThrough,
} from "./rebase-draft";
import type { LoadedDraft } from "./use-expense-load";

/**
 * The saved expense an edit is made on. When a newer one is read, it goes under
 * the edit: only what the person changed stays, and `moved` names what Save
 * would then replace. While a save is on its way, or nobody answered it, a
 * newer row may be that very save, and then it is not a change elsewhere.
 */
export function useEditBase({
	loaded,
	draft,
	setDraft,
	previewOf,
	onStored,
}: {
	loaded: LoadedDraft;
	draft: ExpenseDraft;
	setDraft: (draft: ExpenseDraft) => void;
	/** The `updatedAt` of the row the dry run on the screen is about. */
	previewOf: string | undefined;
	/** A save nobody answered went through, over `before`. `isAll`: nothing was typed since. */
	onStored: (now: ExpenseDraft, before: ExpenseDraft, isAll: boolean) => void;
}) {
	const [base, setBase] = useState(loaded);
	const [both, setBoth] = useState<readonly DraftField[] | null>(null);
	const isSending = useRef(false);
	const lost = useRef<ExpenseDraft | null>(null);
	const [settled, setSettled] = useState(0);
	const stamp = loaded.draft.editing?.updatedAt;

	// biome-ignore lint/correctness/useExhaustiveDependencies: only a newer row, or the end of a save, does anything here
	useEffect(() => {
		const opened = base.draft;
		if (isSending.current || !stamp || stamp === opened.editing?.updatedAt)
			return;
		const now = loaded.draft;
		const sent = lost.current;
		lost.current = null;
		setBase(loaded);
		if (sent && wentThrough({ opened, sent, now })) {
			const typed = rebaseDraft({ opened: sent, mine: draft, now });
			setDraft(typed.draft);
			return onStored(now, opened, typed.kept.length === 0);
		}
		const next = rebaseDraft({ opened, mine: draft, now });
		setDraft(next.draft);
		setBoth((m) => [...new Set([...(m ?? []), ...next.both])]);
	}, [stamp, settled]);

	const [seen, setSeen] = useState<string>();
	useEffect(() => {
		if (previewOf) setSeen(previewOf);
	}, [previewOf]);
	return {
		base,
		/** A newer row came in, and what Save would change of it is not on the screen yet. */
		isUnseen: both !== null && seen !== draft.editing?.updatedAt,
		/** Null until the expense changed elsewhere; a field put back to the saved value is not among them. */
		moved: both?.filter((f) => differs(f, draft, base.draft)) ?? null,
		sending: () => {
			isSending.current = true;
		},
		/** `isLost`: nobody answered, so it may have gone through. */
		failed: (isLost: boolean) => {
			isSending.current = false;
			if (isLost) lost.current ??= draft;
			setSettled((n) => n + 1);
		},
	};
}
