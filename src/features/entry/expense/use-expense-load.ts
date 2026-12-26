"use client";

import { toMinorUnits } from "@retrospend/domain/money";
import { draftFromMinor } from "@retrospend/domain/parse";
import { dayKey } from "@retrospend/domain/time-zone";
import { generateId } from "~/lib/id";
import { buildSharedExpensePrefill } from "~/lib/shared-expense-prefill";
import type { SplitRef } from "~/lib/shared-split-input";
import { api, type RouterOutputs } from "~/trpc/react";
import type { EntryRequest } from "../types";
import type { ExpenseDraft, SpreadChoice } from "./draft";

type CreateRequest = Extract<EntryRequest, { kind: "expense"; mode: "create" }>;
export type ExpenseRequest =
	| CreateRequest
	| Extract<EntryRequest, { kind: "expense"; mode: "edit" }>
	| { kind: "expense"; mode: "editShared"; id: string };

export interface LoadedDraft {
	draft: ExpenseDraft;
	/** The booked home value of a saved expense (edit), shown until the rate changes. */
	bookedHome: { minor: number; currency: string } | null;
	/** Shared edit: someone already verified it, so saving asks again. */
	verified: boolean;
}

const SPREADS: SpreadChoice[] = ["2", "3", "6", "12", "24"];
const spreadOf = (n: number | undefined): SpreadChoice =>
	SPREADS.find((s) => Number(s) === n) ?? "one";

const stampOf = (row: { updatedAt: Date | string }) =>
	new Date(row.updatedAt).toISOString();

export function blankDraft(o: {
	currency: string;
	you: SplitRef;
	request?: CreateRequest;
}): ExpenseDraft {
	const p = o.request?.prefill;
	const currency = p?.currency ?? o.request?.projectCurrency ?? o.currency;
	return {
		editing: null,
		newId: generateId(),
		currency,
		amountText: "",
		minor: p?.minor ?? null,
		title: p?.title ?? "",
		categoryId: p?.categoryId ?? null,
		categoryTouched: !!p?.categoryId,
		date: p?.date ?? dayKey(new Date()),
		rateType: null,
		custom: false,
		customText: "",
		customRate: null,
		savedRate: null,
		projectId: o.request?.projectId ?? null,
		youIncluded: true,
		others: p?.with ?? [],
		paidBy: o.you,
		outsidePayer: null,
		split: "even",
		by: "amount",
		exact: {},
		pct: {},
		shares: {},
		spread: "one",
		exclude: false,
		excludeTouched: false,
		excludeAuto: false,
		note: p?.description ?? "",
		location: p?.location ?? "",
	};
}

type PersonalRow = RouterOutputs["entry"]["expense"]["get"];
type SharedRow = RouterOutputs["sharedTransaction"]["getById"];

function personalLoaded(e: PersonalRow, base: ExpenseDraft): LoadedDraft {
	return {
		bookedHome: e.home,
		verified: false,
		draft: {
			...base,
			editing: { source: "personal", id: e.id, updatedAt: stampOf(e) },
			currency: e.currency,
			minor: toMinorUnits(e.amount, e.currency),
			title: e.title,
			categoryId: e.categoryId,
			categoryTouched: true,
			date: dayKey(new Date(e.date)),
			rateType: e.rateType,
			// A saved custom rate: kept until touched, and what Custom starts from.
			customRate: e.rateType === "custom" ? e.rate : null,
			savedRate: e.rateType === "custom" ? e.rate : null,
			note: e.description ?? "",
			location: e.location ?? "",
			spread: e.isAmortizedParent ? spreadOf(e.children?.length) : "one",
			exclude: e.excludeFromAnalytics,
			excludeTouched: true,
		},
	};
}

function sharedLoaded(
	s: SharedRow,
	base: ExpenseDraft,
	you: SplitRef,
): LoadedDraft {
	const pre = buildSharedExpensePrefill(s, you);
	const toMinor = (n: number) => toMinorUnits(n, s.currency);
	return {
		bookedHome: null,
		verified: s.hasVerifiedParticipants,
		draft: {
			...base,
			editing: { source: "shared", id: s.id, updatedAt: stampOf(s) },
			currency: s.currency,
			minor: toMinor(s.amount),
			title: s.description,
			categoryId: s.category?.id ?? null,
			categoryTouched: true,
			date: dayKey(new Date(s.date)),
			note: s.notes ?? "",
			projectId: s.projectId,
			youIncluded: pre.youIncluded,
			others: pre.splitWith,
			paidBy: pre.paidBy,
			outsidePayer: pre.outsidePayer,
			split: pre.theyOweFullAmount
				? "full"
				: pre.splitMode === "EQUAL"
					? "even"
					: "custom",
			by:
				pre.splitMode === "PERCENTAGE"
					? "pct"
					: pre.splitMode === "SHARES"
						? "shares"
						: "amount",
			exact: Object.fromEntries(
				Object.entries(pre.exactAmounts).map(([k, v]) => [k, toMinor(v)]),
			),
			pct: pre.percentages,
			shares: pre.shares,
		},
	};
}

/**
 * The saved expense an edit starts from: a personal one through
 * expense.getExpense, a shared one through sharedTransaction.getById and
 * the same prefill today's form uses (a saved split reopens as it was). One
 * this browser read before is read again first: the form never starts from a
 * copy that is already being replaced.
 */
export function useExpenseLoad(
	request: ExpenseRequest,
	ctx: { currency: string; you: SplitRef; ready: boolean },
): { loaded: LoadedDraft | null; failed: boolean } {
	const personalId = request.mode === "edit" ? request.id : null;
	const sharedId = request.mode === "editShared" ? request.id : null;
	const personal = api.entry.expense.get.useQuery(
		{ id: personalId ?? "" },
		{ enabled: !!personalId, refetchOnMount: "always" },
	);
	const shared = api.sharedTransaction.getById.useQuery(
		{ id: sharedId ?? "" },
		{ enabled: !!sharedId, refetchOnMount: "always" },
	);
	if (!ctx.ready) return { loaded: null, failed: false };
	const base = blankDraft({
		currency: ctx.currency,
		you: ctx.you,
		request: request.mode === "create" ? request : undefined,
	});
	if (request.mode === "create")
		return {
			loaded: { draft: base, bookedHome: null, verified: false },
			failed: false,
		};
	const row = personalId ? personal : shared;
	if (row.isFetching && !row.isFetchedAfterMount)
		return { loaded: null, failed: false };
	const loaded = personalId
		? personal.data && personalLoaded(personal.data, base)
		: shared.data && sharedLoaded(shared.data, base, ctx.you);
	return { loaded: loaded ?? null, failed: row.isError };
}

/**
 * Reads an expense as it is now, null when there is none; throws while it
 * cannot be read. A new one is looked for by its own id, as whichever kind it
 * was saved: the form may have changed kind since.
 */
export function useReadExpense(you: SplitRef) {
	const utils = api.useUtils();
	const idOf = (d: ExpenseDraft) => d.editing?.id ?? d.newId;
	const cancel = (d: ExpenseDraft) => {
		const id = idOf(d);
		void utils.entry.expense.get.cancel({ id });
		void utils.sharedTransaction.getById.cancel({ id });
	};
	const read = async (d: ExpenseDraft): Promise<LoadedDraft | null> => {
		const id = idOf(d);
		const base = blankDraft({ currency: d.currency, you });
		const now = { staleTime: 0 };
		const orNone = (error: unknown) => {
			const { data } = (error ?? {}) as { data?: { code?: string } | null };
			if (data?.code === "NOT_FOUND") return null;
			throw error;
		};
		if (d.editing?.source !== "shared") {
			const row = await utils.entry.expense.get
				.fetch({ id }, now)
				.catch(orNone);
			if (row) return personalLoaded(row, base);
			if (d.editing) return null;
		}
		const row = await utils.sharedTransaction.getById
			.fetch({ id }, now)
			.catch(orNone);
		return row && sharedLoaded(row, base, you);
	};
	return { read, cancel };
}

/** A saved or prefilled amount starts formatted in the reader's locale. */
export function withAmountText(
	loaded: LoadedDraft,
	locale: string,
): LoadedDraft {
	const d = loaded.draft;
	if (!d.minor || d.amountText) return loaded;
	return {
		...loaded,
		draft: { ...d, amountText: draftFromMinor(d.minor, locale, d.currency) },
	};
}
