"use client";

import { useEffect, useState } from "react";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import type { SplitRef } from "~/lib/shared-split-input";
import { useSavedRow } from "~/lib/use-saved-row";
import type { ExpenseDraft } from "./draft";
import { EXPENSE } from "./rebase-draft";
import {
	type LoadedDraft,
	useReadExpense,
	withAmountText,
} from "./use-expense-load";

/** The saved expense the sheet is open over (lib/use-saved-row.ts); a new one is looked for by its own id. */
export function useExpenseRow(o: {
	opened: LoadedDraft;
	draft: ExpenseDraft;
	setDraft: (draft: ExpenseDraft) => void;
	you: SplitRef;
	onSaved: () => void;
	onFailed: () => void;
}) {
	const { opened, draft, setDraft, onSaved, onFailed } = o;
	const locale = useMoneyLocale();
	const saved = useReadExpense(o.you);
	return useSavedRow({
		opened: opened.draft.editing && opened,
		draftOf: (r) => (r ?? opened).draft,
		draft,
		setDraft,
		merge: EXPENSE,
		stampOf: (r) => r.draft.editing?.updatedAt,
		read: async () => {
			const now = await saved.read(draft);
			return now && withAmountText(now, locale);
		},
		cancel: () => saved.cancel(draft),
		onSaved,
		onFailed,
	});
}

/**
 * The dry run beside the row: one refused because the expense changed reads it
 * again. True while the row was read and no dry run made since is on the screen.
 */
export function useUnseen(
	{ reads, failed }: Pick<ReturnType<typeof useExpenseRow>, "reads" | "failed">,
	{ isPreviewed, stale }: { isPreviewed: boolean; stale: unknown },
): boolean {
	const [seen, setSeen] = useState(0);
	useEffect(() => {
		if (isPreviewed) setSeen(reads);
	}, [isPreviewed, reads]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each refusal
	useEffect(() => {
		if (stale) void failed(stale);
	}, [stale]);
	return seen !== reads;
}
