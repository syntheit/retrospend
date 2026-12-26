import { useCallback, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { transportFor } from "@/data/transport";
import { announceEntryChange } from "@/features/entry/events";
import { isOfflineError } from "@/features/entry/preview";
import { type UndoResult, undoSaved } from "@/features/entry/queue";
import { useFailureText } from "@/lib/failure";
import { useToast } from "@/ui/Toast";
import type { SettleAnswer, SettleDevice } from "./deviceSettle";
import { EditStillSending, type TemplateAnswer } from "./deviceTemplate";
import type { RecurringItem } from "./source";
import { UndoRefused, useRecurringToast } from "./useRecurringToast";

// The hooks of the device settle (deviceSettle.ts): which sheets use it, and
// the toast that ends it.

/**
 * The device's write side, or null: the flag is off, no engine runs yet, or
 * nothing is signed in. For a new template, which is an expense template.
 */
export function useTemplateDevice(): SettleDevice | null {
	const { api, local } = useSession();
	if (!api || !local) return null;
	const writes = deviceWrites(api);
	return writes ? { api, outbox: local.outbox, writes } : null;
}

/**
 * The same for one item, or null when the item is income (income is confirmed
 * and edited online until the device books it).
 */
export function useSettleDevice(item: RecurringItem): SettleDevice | null {
	const device = useTemplateDevice();
	return item.direction === "out" ? device : null;
}

/**
 * Whether the last dry run failed because the server could not be reached
 * (no answer, including the preview's own timeout, as the composer reads it).
 * Only then does Save wait on the phone and the sheet say so: a server answer
 * that failed (a 5xx) keeps the sheet's error line and Save off, as with the
 * flag off. The queued send is stamped and keyed, so a slow server only
 * delays it. `track` wraps the sheet's dry run.
 */
export function useOfflineDryRun() {
	const [offline, setOffline] = useState(false);
	const track = useCallback(
		<T>(run: Promise<T>): Promise<T> =>
			run.then(
				(value) => {
					setOffline(false);
					return value;
				},
				(error: unknown) => {
					setOffline(isOfflineError(error));
					throw error;
				},
			),
		[],
	);
	return { offline, track };
}

/**
 * The toast that ends a device settle: what happened, and Undo while it can
 * be taken back (out of the outbox, or through the server once it was sent).
 */
export function useSettleToast() {
	const t = useTranslations("mobile.recurring.device");
	const tq = useTranslations("mobile.composer.toast");
	const tc = useTranslations("mobile.common");
	const tw = useTranslations("mobile.budget.write");
	const toast = useToast();
	const say = useFailureText();
	return useCallback(
		(
			answer: SettleAnswer,
			done: {
				device: SettleDevice;
				title: string;
				/** The sentence for a settle the server has. */
				synced: string;
				onChanged: () => void;
				/** How Undo takes it back, when the write has its own rules (a category's refuse hook); otherwise the plain outbox undo. */
				undo?: (clientId: string) => Promise<UndoResult>;
			},
		) => {
			const { device, title } = done;
			if (
				answer.settled !== "synced" &&
				answer.settled !== "queued" &&
				answer.settled !== "parked"
			) {
				toast.show({ message: t(answer.settled, { title }) });
				return;
			}
			announceEntryChange();
			done.onChanged();
			const { clientId } = answer;
			const plainUndo = (id: string) =>
				undoSaved({
					outbox: device.outbox,
					api: device.api,
					transport: transportFor(device.api),
					clientId: id,
				});
			const undoable =
				answer.settled === "queued" ||
				(answer.settled === "synced" && answer.undo !== null);
			toast.show({
				message:
					answer.settled === "synced"
						? done.synced
						: answer.settled === "queued"
							? tq("queued", { title })
							: t("parked", { title }),
				undo: undoable
					? {
							label: tc("undo"),
							onUndo: async () => {
								const result = await (done.undo ?? plainUndo)(clientId);
								announceEntryChange();
								toast.show({
									message:
										result === "undone"
											? tw("undone")
											: say(result === "busy" && "busy", tq("undoFailed")),
								});
								if (result === "undone") done.onChanged();
								return result === "busy" && "busy";
							},
						}
					: undefined,
			});
		},
		[t, tq, tc, tw, say, toast],
	);
}

/**
 * The toast that ends a template create or edit: what happened, and Undo
 * while it can be taken back. A refusal to queue (an earlier write to the
 * template is still going) is a sentence and nothing else.
 */
export function useTemplateToast() {
	const t = useTranslations("mobile.recurring.device");
	const tq = useTranslations("mobile.composer.toast");
	const toast = useToast();
	const announce = useRecurringToast();
	return useCallback(
		(
			answer: TemplateAnswer,
			done: {
				title: string;
				/** The sentence for a write the server has. */
				synced: string;
				/** Takes it back; given the answer so it can tell a waiting write from a sent one. */
				undo: (
					answer: Extract<TemplateAnswer, { clientId: string }>,
				) => Promise<void>;
				onChanged: () => void;
			},
		) => {
			const { title } = done;
			if (
				answer.settled !== "synced" &&
				answer.settled !== "queued" &&
				answer.settled !== "parked"
			) {
				toast.show({ message: t(answer.settled, { title }) });
				return;
			}
			announceEntryChange();
			announce({
				message:
					answer.settled === "synced"
						? done.synced
						: answer.settled === "queued"
							? tq("queued", { title })
							: t("parked", { title }),
				// A parked write is not taken back here: Couldn't sync discards it.
				undo:
					answer.settled === "parked"
						? undefined
						: () =>
								done.undo(answer).catch((error: unknown) => {
									// An edit whose send has no answer yet: say so, never send it again.
									if (error instanceof EditStillSending)
										throw new UndoRefused(t("busy", { title }));
									throw error;
								}),
				onChanged: done.onChanged,
			});
		},
		[t, tq, toast, announce],
	);
}
