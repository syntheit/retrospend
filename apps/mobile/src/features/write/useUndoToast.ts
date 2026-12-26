import { useCallback } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { newClientId } from "@/data/ids";
import { announceEntryChange } from "@/features/entry/events";
import { type Failed, failureOf, useFailureText } from "@/lib/failure";
import { useToast } from "@/ui/Toast";

/** Which family of v1 writes an undo token belongs to. */
export type UndoFamily =
	| "budget"
	| "accounts"
	| "transfers"
	| "income"
	| "recurringConfirm"
	| "recurringSkip"
	| "recurringDelete";

/**
 * A money write ends in a toast that undoes it (R15). The token is the
 * server's: single use, 24 hours, and it answers 409 when the rows it guards
 * changed since. `onChanged` runs after the write and after an undo, so the
 * screen behind refreshes either way. An undo can land after the person left
 * that screen, so it also tells every other screen that reads money (Home,
 * Wealth, Budget, Activity) to read again; a write does not need to, since
 * they read again when they come back into focus.
 */
export function useUndoToast(family: UndoFamily) {
	const { api } = useSession();
	const toast = useToast();
	const say = useFailureText();
	const tc = useTranslations("mobile.common");
	const tw = useTranslations("mobile.budget.write");

	const undo = useCallback(
		async (token: string): Promise<Failed> => {
			if (!api) return "error";
			try {
				// A fresh key: undoing is its own write, not a replay of the first.
				const options = { context: { idempotencyKey: newClientId() } };
				if (family === "budget") await api.budget.undo({ token }, options);
				else if (family === "transfers") {
					await api.transfers.undo({ token }, options);
				} else if (family === "income") {
					await api.income.undo({ token }, options);
				} else if (family === "recurringConfirm") {
					await api.recurring.undo({ token }, options);
				} else if (family === "recurringSkip") {
					await api.recurring.undoSkip({ token }, options);
				} else if (family === "recurringDelete") {
					await api.recurring.undoDelete({ token }, options);
				} else await api.accounts.undo({ token }, options);
				return false;
			} catch (error) {
				return failureOf(error);
			}
		},
		[api, family],
	);

	return useCallback(
		(done: {
			message: string;
			/** Null when the server could not make one (the write cannot be taken back). */
			token: string | null;
			onChanged: () => void;
		}) => {
			done.onChanged();
			toast.show({
				message: done.message,
				undo: done.token
					? {
							label: tc("undo"),
							onUndo: async () => {
								const failed = await undo(done.token as string);
								toast.show({
									message: failed ? say(failed, tw("undoError")) : tw("undone"),
								});
								if (failed) return failed;
								// First, so the reload of `onChanged` joins the reads this starts.
								announceEntryChange();
								done.onChanged();
								return false;
							},
						}
					: undefined,
			});
		},
		[toast, tc, tw, say, undo],
	);
}
