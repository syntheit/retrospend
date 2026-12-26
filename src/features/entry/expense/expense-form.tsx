"use client";

import { fromMinor } from "@retrospend/domain/money-minor";
import { draftFromMinor } from "@retrospend/domain/parse";
import { dayKey } from "@retrospend/domain/time-zone";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMoneyLocale } from "~/components/money/use-money-locale";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { Notice } from "~/components/ui/notice";
import { UnsavedChangesDialog } from "~/components/ui/unsaved-changes-dialog";
import { isStale, isUnanswered } from "~/lib/stale";
import { api } from "~/trpc/react";
import { ChangesBlock } from "../changes";
import { EntrySheet } from "../entry-frame";
import { ModeSwitch } from "../mode-switch";
import type { EntryCatalog } from "../shared-ui";
import { FieldError, useSettled } from "../shared-ui";
import type {
	EntryCarry,
	EntryMode,
	EntryPerson,
	EntryRequest,
} from "../types";
import { useRateState } from "./amount-field";
import { isShared, validate } from "./draft";
import { ExpenseFields } from "./expense-fields";
import { MovedExpense } from "./moved-expense";
import { sharesOf } from "./split-view";
import { useDuplicate } from "./use-duplicate";
import { useEditBase } from "./use-edit-base";
import { useExpenseDraft } from "./use-expense-draft";
import {
	type ExpenseRequest,
	type LoadedDraft,
	withAmountText,
} from "./use-expense-load";
import { useExpenseSave } from "./use-expense-save";
import { useProjectMembers, useProjects } from "./use-project-members";

export function ExpenseForm(p: {
	request: ExpenseRequest;
	initial: LoadedDraft;
	catalog: EntryCatalog;
	you: EntryPerson;
	favorites?: readonly string[];
	onClose: () => void;
	onOpen: (r: EntryRequest) => void;
	onMode?: (mode: EntryMode, carry: EntryCarry) => void;
	/** Reads the saved expense again: it changed since. */
	onReread: () => void;
}) {
	const t = useTranslations("entry.expense");
	const home = p.catalog.homeCurrency;
	const locale = useMoneyLocale();
	const loaded = withAmountText(p.initial, locale);
	const [failed, setFailed] = useState(false);
	const youRef = {
		participantType: p.you.participantType,
		participantId: p.you.participantId,
	};
	const x = useExpenseDraft(loaded.draft, {
		you: youRef,
		home,
		categories: p.catalog.categories,
	});
	const { d } = x;
	const projects = useProjects(p.you.participantId);
	const project = useProjectMembers(x);
	const shared = isShared(d);
	const shares = shared ? sharesOf(d, youRef) : null;
	const myShare = shares?.get(`user:${p.you.participantId}`) ?? null;
	const rate = useRateState(d, home, shared ? myShare : d.minor);
	const errors = validate(d, { home, you: youRef, rateMissing: rate.missing });
	const valid = Object.keys(errors).length === 0;
	const [tried, setTried] = useState(false);
	const [confirm, setConfirm] = useState<"discard" | "delete" | null>(null);
	const closing = useRef(false);
	const submitting = useRef(false);
	const category = p.catalog.categories.find((c) => c.id === d.categoryId);
	const s = useExpenseSave(d, {
		home,
		you: youRef,
		valid,
	});
	// Undo changes and the unsaved check compare to the row the edit is made on.
	const { base: initial, ...edit } = useEditBase({
		loaded,
		draft: d,
		setDraft: x.set,
		previewOf: s.previewOf,
		onStored: (now, before, isAll) => {
			s.savedUnheard(now, before);
			if (isAll) close();
		},
	});
	const { onReread } = p;
	// biome-ignore lint/correctness/useExhaustiveDependencies: once for each refusal
	useEffect(() => {
		if (s.isOld) onReread();
	}, [s.isOld]);
	const dirty = JSON.stringify(d) !== JSON.stringify(initial.draft);
	const dup = useDuplicate(d);
	const editing = d.editing;

	const title = editing
		? editing.source === "shared"
			? t("title.editShared")
			: t("title.edit")
		: p.request.mode === "create" && p.request.duplicate
			? t("title.duplicate")
			: p.request.mode === "create" && p.request.projectName
				? t("title.toProject", { project: p.request.projectName })
				: t("title.new");

	const close = () => {
		closing.current = true;
		p.onClose();
	};
	const requestClose = () =>
		dirty && !closing.current ? setConfirm("discard") : close();
	const submit = async (again?: boolean) => {
		setTried(true);
		setFailed(false);
		// One save at a time: a double click or Enter during a save does nothing.
		if (!valid || submitting.current || edit.isUnseen) return false;
		submitting.current = true;
		edit.sending();
		try {
			await s.save(again);
		} catch (error) {
			edit.failed(isUnanswered(error));
			if (isStale(error)) onReread();
			else setFailed(true);
			return false;
		} finally {
			submitting.current = false;
		}
		if (again) {
			p.onOpen({
				kind: "expense",
				mode: "create",
				projectId: d.projectId ?? undefined,
				prefill: { currency: d.currency },
			});
			return false;
		}
		close();
	};

	return (
		<>
			<EntrySheet
				className="md:h-150 md:max-w-4xl"
				detent="large"
				footer={
					editing ? (
						<>
							<Button
								kind="ghost"
								onClick={() =>
									editing.source === "shared"
										? setConfirm("delete")
										: void s.remove().then(close, () => setFailed(true))
								}
							>
								{t("delete")}
							</Button>
							<Button
								disabled={!dirty}
								kind="ghost"
								onClick={() => x.set(initial.draft)}
							>
								{t("undoChanges")}
							</Button>
							<span className="flex-1" />
							<Button
								className="max-md:hidden"
								kind="secondary"
								onClick={requestClose}
							>
								{t("cancel")}
							</Button>
							<Button
								data-sheet-submit=""
								kind="primary"
								loading={s.busy || (edit.isUnseen && valid)}
								onClick={() => void submit()}
							>
								{t("save")}
							</Button>
						</>
					) : (
						<>
							<Button
								className="max-md:hidden"
								kind="ghost"
								onClick={requestClose}
							>
								{t("cancel")}
							</Button>
							<span className="flex-1 max-md:hidden" />
							<Button
								kind="secondary"
								loading={s.busy}
								onClick={() => void submit(true)}
							>
								{t("addAndNew")}
							</Button>
							{/* On a phone the verb sits at the bottom, above the keyboard. */}
							<Button
								className="max-md:flex-1"
								data-sheet-submit=""
								kind="primary"
								loading={s.busy}
								onClick={() => void submit()}
							>
								{t("add")}
							</Button>
						</>
					)
				}
				headerSlot={
					editing || !p.onMode ? undefined : (
						<ModeSwitch carry={d} mode="expense" onMode={p.onMode} />
					)
				}
				onOpenChange={(open) => (open ? undefined : requestClose())}
				onSubmit={() => submit()}
				open
				title={title}
				wide
			>
				<ExpenseFields
					bookedHome={initial.bookedHome}
					catalog={p.catalog}
					changes={
						<>
							<ChangesBlock
								byDesign={
									shared
										? ["accounts", "netWorth"]
										: ["accounts", "netWorth", "owed.owedToYou", "owed.youOwe"]
								}
								cannot={valid ? s.previewError : null}
								diff={valid ? s.preview : null}
								edit={!!editing}
								loading={s.previewLoading}
							/>
							{failed ? <FieldError text={t("error.save")} /> : null}
						</>
					}
					duplicate={dup}
					errors={errors}
					favorites={p.favorites}
					notice={
						edit.moved ? (
							<MovedExpense
								both={edit.moved}
								catalog={p.catalog}
								projects={projects}
								saved={initial.draft}
							/>
						) : initial.verified ? (
							<Notice>{t("verified")}</Notice>
						) : null
					}
					onProject={project.pick}
					projectMembers={project.members}
					projects={projects}
					rate={rate}
					shares={shares}
					today={dayKey(new Date())}
					tried={tried}
					x={x}
					you={p.you}
				/>
			</EntrySheet>
			<UnsavedChangesDialog
				description={t("discard.body")}
				onDiscard={close}
				onOpenChange={(o) => !o && setConfirm(null)}
				onStay={() => setConfirm(null)}
				open={confirm === "discard"}
				title={t("discard.title")}
			/>
			<ConfirmationDialog
				confirmLabel={t("deleteShared.confirm")}
				isLoading={s.busy}
				onConfirm={() => void s.remove().then(close, () => setFailed(true))}
				onOpenChange={(o) => !o && setConfirm(null)}
				open={confirm === "delete"}
				title={t("deleteShared.title", { title: d.title })}
				variant="destructive"
			/>
		</>
	);
}
