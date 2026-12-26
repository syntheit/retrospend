import { useState } from "react";
import { View } from "react-native";
import { useTranslations } from "use-intl";
import { useSession } from "@/auth/session";
import { useUnsureText } from "@/features/write/useUnsure";
import type { ComposerPrefill } from "@/surfaces/prefill";
import { EmptyState } from "@/ui/EmptyState";
import { SkeletonRows } from "@/ui/Skeleton";
import { Text } from "@/ui/Text";
import type { MenuItem } from "@/ui/types";
import { useMoneyLines } from "./AmountCard";
import { ComposerFrame } from "./ComposerFrame";
import { useExpenseFrame } from "./ExpenseComposer";
import {
	type SavedEntry,
	useEditEntry,
	useEntryCatalog,
	useReread,
} from "./hooks";
import { useIncomeFrame } from "./IncomeComposer";
import { MovedNote } from "./MovedNote";
import type { RestoredDraft } from "./pendingDraft";
import { RateField } from "./RateField";
import { SyncIssues } from "./SyncIssues";
import { useTransferFrame } from "./TransferComposer";
import type { EntryCatalog, EntryMode } from "./types";
import { useComposerPreview } from "./useComposerPreview";
import { useDeleteEntry } from "./useDeleteEntry";
import { useEntryForm } from "./useEntryForm";
import { useEntrySave } from "./useEntrySave";
import { usePendingRestore } from "./usePendingRestore";
import { useSplitView } from "./useSplitView";

interface ComposerProps {
	onDone: () => void;
	initialMode?: EntryMode;
	/** The host shows the mode in its title. */
	onModeChange?: (mode: EntryMode) => void;
	/** The composer sits on a sheet: it takes the sheet's surface, not the page's. */
	surface?: boolean;
	/** What a share, a Shortcut or a retrospend://add link filled in. */
	prefill?: ComposerPrefill;
	/** The saved expense to edit; the composer then edits it instead of adding. */
	editId?: string;
	/** The id is a split expense's, not a personal one's. */
	editShared?: boolean;
	/** An entry still waiting on this phone to edit; Save writes it again in its place. */
	pendingId?: string;
	/** Told whether anything was typed or picked since the composer opened. */
	onDirtyChange?: (dirty: boolean) => void;
}

/**
 * Add expense, Add income and Add transfer in one frame. The same component
 * sits in the iPhone tab, the iPad form sheet and the Android bottom sheet;
 * `onDone` closes whichever it is in.
 */
export function EntryComposer(props: ComposerProps) {
	// Retry starts the reads over: a new key remounts the loader.
	const [attempt, setAttempt] = useState(0);
	return (
		<ComposerLoader
			key={attempt}
			{...props}
			onRetry={() => setAttempt((n) => n + 1)}
		/>
	);
}

/** The reads the composer waits for: loading rows, or the error with Retry. */
function ComposerLoader({
	onRetry,
	...props
}: ComposerProps & { onRetry: () => void }) {
	const t = useTranslations("mobile.composer");
	const catalog = useEntryCatalog();
	const edit = useEditEntry(props.editId, props.editShared);
	const restore = usePendingRestore(props.pendingId);
	const { state } = useSession();
	// The profile is cached on sign in; without it there is no "you" to split with.
	if (state.status !== "signedIn" || !state.me) {
		return (
			<Notice
				detail={t("loadErrorDetail")}
				onRetry={onRetry}
				title={t("loadError")}
			/>
		);
	}
	if (catalog.status === "loading") {
		return <Notice loading />;
	}
	if (catalog.status === "error") {
		return (
			<Notice
				detail={t("loadErrorDetail")}
				onRetry={onRetry}
				title={t("loadError")}
			/>
		);
	}
	if (edit.status === "loading" || restore.status === "loading") {
		return <Notice loading />;
	}
	if (restore.status === "gone") {
		return <Notice title={t("toast.editSynced")} />;
	}
	if (edit.status === "error") {
		return (
			<Notice
				detail={t("loadErrorDetail")}
				onRetry={onRetry}
				title={t("editLoadError")}
			/>
		);
	}
	if (edit.status === "ready" && edit.saved.kind === "shared") {
		// A payment settled it, or the project does not let you: the server refuses either.
		if (!edit.saved.entry.canEdit) {
			return <Notice detail={t("editLockedDetail")} title={t("editLocked")} />;
		}
	}
	return (
		<Form
			{...props}
			catalog={catalog.catalog}
			edit={edit.status === "ready" ? edit.saved : undefined}
			restored={restore.status === "ready" ? restore.restored : undefined}
		/>
	);
}

/**
 * A state in the sheet's own surface (the loading panel is transparent, never
 * a gray box): rows while it loads, a message with Retry when it failed, a
 * plain message when nothing can change.
 */
function Notice({
	title,
	detail,
	loading = false,
	onRetry,
}: {
	title?: string;
	detail?: string;
	loading?: boolean;
	onRetry?: () => void;
}) {
	const tc = useTranslations("mobile.common");
	return (
		<View style={{ flex: 1 }}>
			{loading ? (
				<SkeletonRows />
			) : (
				<EmptyState
					actionLabel={onRetry ? tc("retry") : undefined}
					detail={detail}
					onAction={onRetry}
					title={title ?? ""}
				/>
			)}
		</View>
	);
}

type FormProps = ComposerProps & {
	catalog: EntryCatalog;
	edit?: SavedEntry;
	/** The draft of a waiting entry being edited. */
	restored?: RestoredDraft;
};

function Form({
	catalog,
	initialMode = "expense",
	onDone,
	onModeChange: told,
	surface,
	prefill,
	edit,
	restored,
	pendingId,
	onDirtyChange,
}: FormProps) {
	const t = useTranslations("mobile.composer");
	const form = useEntryForm({
		catalog,
		initialMode: restored?.mode ?? initialMode,
		prefill,
		edit,
		restored,
		onDirtyChange,
	});
	const saved = useReread(form);
	const [paused, setPaused] = useState(false);
	const pv = useComposerPreview(form, saved.reread, paused);
	const { add, busy, unsure } = useEntrySave({
		form,
		write: pv.write,
		blocked: pv.blocked,
		replaceId: pendingId,
		saved,
		setPaused,
		onDone,
	});
	const unsureText = useUnsureText(unsure);
	const lines = useMoneyLines(form);
	const split = useSplitView(form, pv, form.saved);
	// Every saved expense deletes from here; a split asks first and Undo brings
	// back every share.
	const canDelete = form.editing && edit !== undefined;
	const { mode, expense, rated, tried } = form;
	// The system alert after the server's dry run, then the Undo toast.
	const askDelete = useDeleteEntry({
		id: expense.id,
		shared: edit?.kind === "shared",
		title: expense.title,
		onDeleted: onDone,
	});

	const rate =
		rated && form.foreign ? (
			<RateField
				choice={rated}
				currency={rated.currency}
				error={tried && form.rateProblem === true}
				homeCurrency={form.homeCurrency}
				keptHome={mode === "expense" ? (expense.editing?.home ?? null) : null}
				onChange={(patch) =>
					mode === "income" ? form.patchIncome(patch) : form.patchExpense(patch)
				}
				onTypingChange={form.setTyping}
				options={form.rateOptions}
				shared={form.sharedExpense}
			/>
		) : null;

	const underAmount = rate;

	const notices = (
		<>
			<SyncIssues />
			{unsureText ? (
				<Text accessibilityLiveRegion="polite" tone="attention" variant="small">
					{unsureText}
				</Text>
			) : null}
			{form.moved ? <MovedNote catalog={catalog} moved={form.moved} /> : null}
			{prefill?.file ? <Text tone="fg2">{t("sharedFileNotice")}</Text> : null}
		</>
	);

	const onModeChange = (next: EntryMode) => {
		form.setMode(next);
		form.setTried(false);
		form.setTarget("amount");
		// Each mode has its own amount: the keys are up for it, as on a new entry.
		form.setPadOpen(true);
		told?.(next);
	};

	// A saved expense's menu: Undo changes once something changed, and Delete.
	const actions: MenuItem[] = [
		...(form.dirty && form.editing
			? [{ id: "undo", label: t("undoChanges"), onPress: form.undoChanges }]
			: []),
		...(canDelete
			? [
					{
						id: "delete",
						label: t("delete.row"),
						destructive: true,
						onPress: askDelete,
					},
				]
			: []),
	];

	// One frame for all three modes, so the head, the segmented control, the
	// amount and the keypad stay mounted when the mode changes. Each mode builds
	// its details; only the one on screen runs its effects.
	const shared = {
		busy,
		catalog,
		form,
		lines,
		notices,
		onAdd: add,
		onCancel: onDone,
		onModeChange,
		pv,
		surface,
	};
	const expenseFrame = useExpenseFrame({
		...shared,
		actions,
		active: mode === "expense",
		rate: underAmount,
		split,
	});
	const incomeFrame = useIncomeFrame({
		...shared,
		active: mode === "income",
		rate: underAmount,
	});
	const transferFrame = useTransferFrame({
		...shared,
		active: mode === "transfer",
	});
	const frame =
		mode === "expense"
			? expenseFrame
			: mode === "income"
				? incomeFrame
				: transferFrame;
	return <ComposerFrame {...frame} />;
}
