import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { newClientId } from "@/data/ids";
import { transportFor } from "@/data/transport";
import { type Failed, outcomeOf, useFailureText } from "@/lib/failure";
import { useToast } from "@/ui/Toast";
import type { PendingWrite } from "./draft";
import { saveExpenseEdit } from "./edit";
import { announceEntryChange } from "./events";
import {
	queueExpenseChange,
	replaceEntry,
	type SaveOutcome,
	saveEntry,
	undoSaved,
} from "./queue";
import { undoWith } from "./send";
import type { EntryForm } from "./useEntryForm";

/**
 * Add and Save: an add goes through the outbox (it waits on the phone when
 * the server can not be reached), an edit is sent at once and never queued.
 * Both end in a toast with Undo (R15). A retry of the same edit body keeps
 * its idempotency key, so a lost answer replays instead of writing twice.
 */
export function useEntrySave({
	form,
	write,
	blocked,
	replaceId,
	onDone,
}: {
	form: EntryForm;
	write: PendingWrite | null;
	blocked: boolean;
	/** A waiting entry this add replaces (its client id). */
	replaceId?: string;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.composer");
	const ts = useTranslations("mobile.settings");
	const say = useFailureText();
	const toast = useToast();
	const { api, local } = useSession();
	const [busy, setBusy] = useState(false);
	/** Nothing was written: the composer stays open with what was typed. */
	const showFailed = () => toast.show({ message: ts("saveError") });

	// One key per edit body, kept across retries of the same body (R30).
	const editKey = useRef({ body: "", key: "" });
	function keyFor(body: string) {
		if (editKey.current.body !== body) {
			editKey.current = { body, key: newClientId() };
		}
		return editKey.current.key;
	}

	/**
	 * Dev flag: the edit is booked on the device and queued; a flush sends it,
	 * and until then Undo takes it back out.
	 */
	async function queueEdit(): Promise<boolean> {
		const writes =
			write?.entity === "expenses" && api ? deviceWrites(api) : null;
		if (!write || !api || !local || !writes) return false;
		setBusy(true);
		const queued = await queueExpenseChange({
			outbox: local.outbox,
			writes,
			change: { kind: "update", body: write.body },
			opened: form.expense.editing?.updatedAt ?? null,
		})
			.catch(() => null)
			.finally(() => setBusy(false));
		if (!queued) {
			showFailed();
			return true;
		}
		if (queued.status !== "queued") {
			toast.show({
				message: t(
					queued.status === "parked" ? "toast.parkedRow" : "toast.notRead",
				),
			});
			return true;
		}
		announceEntryChange();
		toast.show({
			message: t("toast.queued", { title: write.label }),
			undo: {
				label: t("undo"),
				onUndo: async () => {
					const result = await undoSaved({
						outbox: local.outbox,
						api,
						transport: transportFor(api),
						clientId: queued.clientId,
					});
					announceEntryChange();
					toast.show({
						message:
							result === "undone"
								? t("toast.undone", { title: write.label })
								: say(result === "busy" && "busy", t("toast.undoFailed")),
					});
					return result === "busy" && "busy";
				},
			},
		});
		onDone();
		return true;
	}

	async function saveEdit() {
		if (!write || !api || busy || blocked) return;
		if (await queueEdit()) return;
		setBusy(true);
		const outcome = await saveExpenseEdit(
			api,
			write,
			keyFor(JSON.stringify(write.body)),
		).finally(() => setBusy(false));
		if (outcome.status !== "saved") {
			toast.show({
				message:
					outcome.status === "offline"
						? t("toast.editOffline")
						: say(outcome.status === "busy" && "busy", t("toast.editRefused")),
			});
			return;
		}
		announceEntryChange();
		const { undo } = outcome;
		toast.show({
			message: t("toast.edited", { title: write.label }),
			undo: {
				label: t("undo"),
				onUndo: async () => {
					const failed = await outcomeOf(
						undoWith(transportFor(api), undo, newClientId()),
					);
					announceEntryChange();
					toast.show({
						message: failed
							? say(failed, t("toast.undoFailed"))
							: t("toast.restored", { title: write.label }),
					});
					return failed;
				},
			},
		});
		onDone();
	}

	function showSaved(
		outcome: SaveOutcome,
		title: string,
		onUndo: () => Promise<Failed>,
	) {
		const message =
			outcome.status === "synced"
				? t("toast.added", { title })
				: outcome.status === "queued"
					? t("toast.queued", { title })
					: t("toast.parked", { title });
		const undoable =
			outcome.status === "queued" ||
			(outcome.status === "synced" && outcome.undo !== null);
		toast.show({
			message,
			undo: undoable ? { label: t("undo"), onUndo } : undefined,
		});
	}

	async function add() {
		form.setTried(true);
		if (form.editing) return saveEdit();
		if (!write || !api || !local || busy || blocked) return;
		setBusy(true);
		const input = {
			outbox: local.outbox,
			api,
			transport: transportFor(api),
			write,
		};
		let outcome: SaveOutcome | null;
		try {
			outcome = replaceId
				? await replaceEntry({ ...input, replaceId })
				: await saveEntry(input);
		} catch {
			showFailed();
			return;
		} finally {
			setBusy(false);
		}
		// Editing a waiting entry that a flush sent meanwhile: the server has it,
		// so say so and leave it to Activity.
		if (!outcome) {
			toast.show({ message: t("toast.editSynced") });
			announceEntryChange();
			onDone();
			return;
		}
		announceEntryChange();
		const clientId = String(write.body.id);
		showSaved(outcome, write.label, async () => {
			const result = await undoSaved({
				outbox: local.outbox,
				api,
				transport: transportFor(api),
				clientId,
			});
			announceEntryChange();
			toast.show({
				message:
					result === "undone"
						? t("toast.undone", { title: write.label })
						: say(result === "busy" && "busy", t("toast.undoFailed")),
			});
			return result === "busy" && "busy";
		});
		form.setDrafts(form.fresh());
		form.setTried(false);
		form.setStep("quick");
		onDone();
	}

	return { add, busy };
}
