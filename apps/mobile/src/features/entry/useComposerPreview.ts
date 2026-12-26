import { useMemo } from "react";
import { useTranslations } from "use-intl";
import { useAskAgain } from "@/lib/useAskAgain";
import {
	buildExpenseUpdate,
	buildExpenseWrite,
	buildIncomeWrite,
	buildTransferWrite,
	knownPeople,
	type PendingWrite,
	splitRows,
} from "./draft";
import { type Reread, useEntryPreview } from "./hooks";
import { planOf, splitSharesOf } from "./preview";
import type { EntryForm } from "./useEntryForm";

/**
 * The write the open mode would send, the server's dry run of exactly that
 * body, and what the screens show from it: whether Save has to wait, the
 * split rows with the server's shares, and what Use my plan would assign.
 * Nothing here computes a figure.
 */
export function useComposerPreview(
	form: EntryForm,
	reread?: () => Promise<Reread>,
	/** An edit is on its way, or nobody can tell whether it was saved. */
	paused = false,
) {
	const t = useTranslations("mobile.composer");
	const { catalog, editing, expense, income, transfer, locale, meId, mode } =
		form;
	const expenseWrite = useMemo(
		() =>
			expense.editing
				? buildExpenseUpdate(expense, { locale, catalog, meId })
				: buildExpenseWrite(expense, { locale, meId, catalog }),
		[expense, locale, meId, catalog],
	);
	const incomeWrite = useMemo(
		() =>
			buildIncomeWrite(income, {
				locale,
				hasBudget: catalog.hasBudget,
				places: catalog.places,
			}),
		[income, locale, catalog.hasBudget, catalog.places],
	);
	const transferWrite = useMemo(
		() => buildTransferWrite(transfer, { locale, places: catalog.places }),
		[transfer, locale, catalog.places],
	);
	const write: PendingWrite | null =
		mode === "expense"
			? expenseWrite
			: mode === "income"
				? incomeWrite
				: transferWrite;
	const { state: preview, retry } = useEntryPreview(write, reread, paused);
	useAskAgain(
		!paused && preview.status === "refused" && preview.reason === "busy",
		retry,
		JSON.stringify(write?.body),
	);
	// Use my plan: the lines it would write come with the same dry run.
	const plan =
		mode === "income" && income.usePlan && preview.status === "ready"
			? planOf(preview.diff)
			: null;
	// Save waits for the dry run of exactly what it will send. Offline there is
	// none and an add waits on the phone, but an edit is never queued: it needs
	// the dry run, so only a ready one lets it through. A refused one can not be saved.
	// A custom split is only as good as the server's check of its parts, so it
	// waits for the dry run even offline.
	const custom =
		mode === "expense" &&
		write?.entity === "shared-expenses" &&
		expense.splitMode !== "EQUAL";
	const blocked =
		!paused &&
		write !== null &&
		preview.status !== "ready" &&
		(editing || custom || preview.status !== "offline");
	// Each share is the server's, from the dry run of this very write.
	const shares = useMemo(
		() =>
			mode === "expense" && preview.status === "ready"
				? splitSharesOf(preview.diff)
				: null,
		[mode, preview],
	);
	const rows = useMemo(
		() =>
			splitRows(expense, {
				locale,
				meId,
				people: knownPeople(expense, catalog.people),
				youLabel: t("you"),
				shares,
			}),
		[expense, locale, meId, catalog.people, t, shares],
	);
	return { write, preview, retry, plan, blocked, rows, custom };
}

export type ComposerPreview = ReturnType<typeof useComposerPreview>;
