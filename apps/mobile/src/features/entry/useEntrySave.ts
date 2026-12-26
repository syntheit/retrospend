import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { newClientId } from "@/data/ids";
import { transportFor } from "@/data/transport";
import { useUnsure, useUnsureText } from "@/features/write/useUnsure";
import { type Failed, outcomeOf, useFailureText } from "@/lib/failure";
import { useToast } from "@/ui/Toast";
import { type PendingWrite, sentBody } from "./draft";
import { saveExpenseEdit } from "./edit";
import { announceEntryChange } from "./events";
import type { useReread } from "./hooks";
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
 * Both end in a toast with Undo (R15). An edit of an expense that changed
 * meanwhile writes nothing: the composer takes the newer one in, and the person
 * saves again. When nobody can tell whether an edit was saved, the expense is
 * read before anything else is sent. Only the very same edit may go again
 * without that: its idempotency key gives back its answer, with the Undo.
 */
export function useEntrySave({
	form,
	write,
	blocked,
	replaceId,
	saved,
	setPaused = () => {},
	onDone,
}: {
	form: EntryForm;
	write: PendingWrite | null;
	blocked: boolean;
	/** A waiting entry this add replaces (its client id). */
	replaceId?: string;
	/** The open expense, read again: it changed since, or nobody can tell whether it was saved. */
	saved?: ReturnType<typeof useReread>;
	/** No dry run while an edit is on its way, or nobody can tell whether it was saved. */
	setPaused?: (paused: boolean) => void;
	onDone: () => void;
}) {
	const t = useTranslations("mobile.composer");
	const ts = useTranslations("mobile.settings");
	const say = useFailureText();
	const toast = useToast();
	const { api, local } = useSession();
	const [busy, setBusy] = useState(false);
	/**
	 * Nothing was written, and why: the composer stays open with what was typed
	 * and says it above the button (a toast is under the sheet). It stands until
	 * something else is typed or Save is pressed again. The composer can be closed
	 * while a save runs: what comes of it then is said over the page.
	 */
	const [kept, setKept] = useState<string | null>(null);
	const typed = write && JSON.stringify(write.body);
	// biome-ignore lint/correctness/useExhaustiveDependencies: what was said belongs to what was typed
	useEffect(() => setKept(null), [typed]);
	const isGone = useRef(false);
	useEffect(() => {
		isGone.current = false;
		return () => {
			isGone.current = true;
		};
	}, []);
	const tell = (words: string) => {
		if (isGone.current) toast.show({ message: words });
		else setKept(words);
	};
	const showFailed = () => tell(ts("saveError"));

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
			tell(t(queued.status === "parked" ? "toast.parkedRow" : "toast.notRead"));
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

	const unsure = useUnsure({
		read: async (options) => (await saved?.read(options)) ?? null,
		settle: (row) => {
			const { editing } = form.expense;
			if (!row || row.entry.updatedAt === editing?.updatedAt) return false;
			if (!form.isSavedIn(row)) return saved?.take(row) ?? false;
			announceEntryChange();
			toast.show({ message: t("toast.edited", { title: form.expense.title }) });
			onDone();
			return true;
		},
		onFailed: showFailed,
	});
	const isPaused = form.editing && (busy || unsure.state !== null);
	useEffect(() => setPaused(isPaused), [isPaused, setPaused]);

	/** Sends the edit, and settles what the server refused; the answer of one it took. */
	async function sendEdit(sent: PendingWrite, body: string) {
		if (!api) return null;
		const takeBack = form.markSent();
		const outcome = await saveExpenseEdit(api, sent, keyFor(body));
		if (outcome.status === "saved") return outcome;
		// A replay that failed says nothing of the edit before it.
		if (outcome.status === "unsure" || unsure.state) {
			void unsure.run();
			return null;
		}
		takeBack();
		const end = outcome.status === "changed" ? await saved?.reread() : null;
		// The composer says so, and shows what Save would change now.
		if (end === "moved" && !isGone.current) return null;
		tell(
			end === "offline"
				? t("toast.editOffline")
				: say(outcome.status === "busy" && "busy", t("toast.editRefused")),
		);
		return null;
	}

	async function saveEdit() {
		if (!api || busy || blocked) return;
		const body = write && JSON.stringify(sentBody(write));
		if (unsure.state && body !== editKey.current.body) return unsure.run();
		if (!write || !body || (!unsure.state && (await queueEdit()))) return;
		setBusy(true);
		const outcome = await sendEdit(write, body).finally(() => setBusy(false));
		if (!outcome) return;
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
		setKept(null);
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

	return {
		add,
		busy: busy || unsure.state === "checking",
		/** How the last press ended when it did not go through, for the frame to say. */
		note: useUnsureText(unsure.state) ?? kept,
		/** Says why something else pressed in the composer did not go through (Delete), in the same place. */
		tell,
		/** That was pressed again: what was said of it goes. */
		untell: () => setKept(null),
	};
}
