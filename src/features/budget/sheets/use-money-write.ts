"use client";

import { useTranslations } from "next-intl";
import { useRef } from "react";
import {
	type KeyedMutation,
	type SentWrite,
	useSentWrite,
} from "~/lib/use-sent-write";
import type { Diff } from "./figure-changes";
import { type DryRun, useDryRun } from "./use-dry-run";
import { useBudgetWrite } from "./use-write";

/**
 * A money sheet's whole write path (R30, R15): the server's dry run of
 * `input` (`preview`), Save through the same mutation (`commit`), the page
 * refreshed, then one toast with Undo that runs `undo`. Tokens for undo come
 * from what the write returned, never from client math. `ready` is true only
 * while the dry run answers for the input on screen.
 */
export function useMoneyWrite<I, P extends Diff, R>(o: {
	input: I | null;
	preview: (input: I) => Promise<P>;
	commit: (input: I) => Promise<R>;
	/** The toast text, from what was written. */
	toast: (result: R, input: I) => string;
	/** The inverse write, or none when the write moves no money to take back. */
	undo?: (result: R, input: I) => (() => Promise<unknown>) | undefined;
	/** Runs after the write, before the toast (a follow-up read). */
	after?: (result: R, input: I) => void;
}): {
	dry: DryRun<P>;
	ready: boolean;
	submit: () => Promise<false | undefined>;
} {
	const { refresh, saved } = useBudgetWrite();
	const dry = useDryRun(o.preview, o.input);
	const latest = useRef(o);
	latest.current = o;
	const submit = async () => {
		const { input, commit, toast, undo, after } = latest.current;
		if (input === null) return false;
		const result = await commit(input);
		await refresh();
		after?.(result, input);
		saved(toast(result, input), undo?.(result, input));
		return undefined;
	};
	return { dry, ready: dry.status === "ready", submit };
}

/**
 * The key of one opening of a budget sheet (lib/use-sent-write.ts). Every write
 * the sheet can make takes `options` and is sent through it, so a sheet with two
 * modes still stores one.
 */
export function useSheetKey(typed: unknown, onClose: () => void): SentWrite {
	const { saved } = useBudgetWrite();
	return useSentWrite({
		typed,
		onStored: ({ words, undo }) => {
			saved(words, undo);
			onClose();
		},
	});
}

/**
 * `useMoneyWrite` for a sheet that sends its key. The words and the Undo of a
 * press are made before it is sent, from its dry run, as a press that is found
 * later has no answer. So `undo` names rows by the ids in `input`: a dry run's
 * own ids are of rows that were rolled back.
 */
export function useKeyedWrite<I, P extends Diff, R extends P>(o: {
	sent: SentWrite;
	input: I | null;
	preview: (input: I) => Promise<P>;
	write: KeyedMutation<I, R>;
	toast: (result: P, input: I) => string;
	/** The server works the amount in `toast` out when it writes, so a dry run may have named another. */
	isServerAmount?: boolean;
	undo?: (input: I, result: P) => (() => Promise<unknown>) | undefined;
	after?: (result: R, input: I) => void;
}) {
	const t = useTranslations("moved");
	const { refresh, saved } = useBudgetWrite();
	const { sent } = o;
	const dry = useDryRun(async (input: I) => {
		try {
			return await o.preview(input);
		} catch (error) {
			sent.refused(error);
			throw error;
		}
	}, o.input);
	const latest = useRef({ ...o, dry });
	latest.current = { ...o, dry };
	const submit = async () => {
		const { sent, input, dry, write, toast, undo, after } = latest.current;
		if (sent.isAsking() || input === null || dry.status !== "ready")
			return false;
		const end = await sent.send(write, input, {
			words: latest.current.isServerAmount
				? t("saved")
				: toast(dry.preview, input),
			undo: undo?.(input, dry.preview),
		});
		if (!end) return false;
		await refresh();
		after?.(end.answer, input);
		saved(toast(end.answer, input), undo?.(input, end.answer));
		return undefined;
	};
	return {
		dry,
		unsure: sent.unsure,
		/** While nobody can tell how the last press ended, Save asks again. */
		ready:
			sent.unsure === "waiting" ||
			(sent.unsure === null && dry.status === "ready"),
		submit,
	};
}
