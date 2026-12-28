/**
 * The month close on a device (docs/roadmap/slice-device-month-close.md, PR2):
 * what the server's ensureMonthsClosed does, over the device's settled book.
 * Pure: it reads, it computes, it returns records. Sealing, sending, the
 * compare-and-swap and the ids of the records are the vault client's (K9).
 *
 * - SETTLED ONLY. A close reads the store's committed rows through one
 *   snapshot, never an overlay of the outbox (`readOverlaid`), so two devices
 *   with different queued writes compute the same close. `store` is a `Store`
 *   on purpose: an overlay is a transaction, which has no snapshot, and the
 *   close refuses it (`CloseNotSettled`).
 * - ONE PIN. The sealed frozen source and the snapshot are taken once per
 *   call (`pinSealed`); the month view that funds a Limits month reads the
 *   same ones the close did.
 * - EVERY RULE IS THE DOMAIN'S. Summaries, checkpoints (print included, with
 *   the domain's sha256), the window, the recalculation and the funding rule
 *   come from @retrospend/domain/envelope; nothing here does money math.
 * - NEVER BEFORE THE NEWEST. A month at or before the newest sealed close is
 *   never closed: that would rewrite a past carry from today's rules.
 * - NO PER-BLOCK KEYS. A book whose closes would carry the budget block's
 *   keys for people and events (shared costs, including a shared cost whose
 *   rate is missing: its row id in the checkpoint is a block key) is refused with
 *   `CloseNeedsStablePeople` until K7 gives stable ids.
 * - A REVISION NEVER FUNDS. PLAN_FUND is for the current month only, and only
 *   while it has none; a late edit or a revision of a closed month produces no
 *   funding row, and the records of an update have no place for one.
 *
 * Which closes changed is found by recomputing every close from the book's
 * start and comparing (a device pass starts there anyway), so a change no
 * mark names is still found. The marks only decide how a change counts: in
 * place inside its window, or as a revision after it.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import {
	type ChangeDay,
	lateOnly,
	MARK_COLLAPSE_AT,
	reviseCloses,
} from "@retrospend/domain/envelope/close-revise";
import { computeBook } from "@retrospend/domain/envelope/engine";
import { loadBookFrom } from "@retrospend/domain/envelope/load-book";
import {
	closeCheckpoint,
	closeSummary,
	MONTH_FUNDING_KINDS,
	needsFunding,
	type PlanFundRow,
	planFundRows,
} from "@retrospend/domain/envelope/month-close";
import { monthViewFrom } from "@retrospend/domain/envelope/month-read";
import { isoDateIn, monthsFrom } from "@retrospend/domain/envelope/months";
import { ownRowIds } from "@retrospend/domain/envelope/split-block";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import { sha256Base64url } from "@retrospend/domain/sha256";
import { BudgetUnreadable, bookOf } from "./budget-book";
import { monthSourceOf } from "./budget-figures";
import { storeBookSource } from "./budget-source";
import {
	type CloseSource,
	closeGapMonths,
	closeRowOf,
	sealedClosesOf,
	withCloseSource,
} from "./close-sealed";
import { pinSealed, type SealedFrozenSource } from "./frozen-sealed";
import type { MonthCloseRecord } from "./month-close-records";
import type { Snapshot, Store } from "./port";

/** A change a device made to a ledger row of a closed month: its month and its own clock. */
export interface ChangeMark {
	/** The earliest month the change reached (LEAST of the old and new date). */
	fromMonth: MonthKey;
	/** ISO instant on the writing device's clock. */
	changedAt: string;
}

export interface BookCloseRequest {
	/** The device's store. Only its committed rows are read, through one snapshot. */
	store: Store;
	userId: string;
	/** The instant of this pass: today for the book, and the closedAt of a first close. */
	at: Date;
	/** A fresh id for the recalculation a revision after the window carries. */
	changeId: string;
	/** The device's sealed set, pinned once for the pass. */
	sealed?: SealedFrozenSource;
	/**
	 * Where the closes are, the host's decision from the account's protection
	 * state (`withCloseSource`, close-sealed.ts). "table" (the default): the
	 * closes are `closes`. "sealed" (a protected account): the closes are the
	 * sealed set's `monthCloses` (the ones that open and bind to their ids), a
	 * set that has not loaded makes the pass unreadable (BudgetUnreadable), a
	 * month whose close is in the vault but did not open refuses it
	 * (`CloseUnreadable`) rather than closing over a missing close, and `closes`
	 * must be absent.
	 */
	closeSource?: CloseSource;
	/**
	 * Every sealed close of the book, for a "table" pass (the newest bounds what
	 * may be closed). Their checkpoints are not read: a pass runs from the
	 * book's start.
	 */
	closes?: readonly MonthCloseRecord[];
	/**
	 * Change marks of the settled records, the device's own and those of its
	 * other devices. Each carries the clock of the device that wrote it.
	 */
	marks: readonly ChangeMark[];
	/**
	 * Own ledger rows dated in `month` first written after `closedAt`: the
	 * "Includes 3 late expenses" count. Only the sealed rows know their first
	 * write, so the client counts them; an edit is not an entry.
	 */
	lateEntries: (month: MonthKey, closedAt: string) => number;
}

/** A close whose record changes, and why. */
export interface CloseUpdate {
	/**
	 * `late`: the numbers moved inside the window, updated in place (same
	 * revision, `lateEntries` recounted). `revised`: moved after it, revision
	 * + 1 with the recalculation. `refreshed`: the numbers did not move; the
	 * checkpoint or the covered marks did.
	 */
	kind: "late" | "revised" | "refreshed";
	close: MonthCloseRecord;
}

/** The PLAN_FUND rows the current Limits month opens with; ids and batch are the caller's. */
export interface FundingSet {
	month: MonthKey;
	rows: PlanFundRow[];
}

export interface MonthClosePass {
	/** Closes for the months due, oldest first, each in its own record. */
	firstCloses: MonthCloseRecord[];
	/** Existing closes whose record changes, oldest first. */
	updates: CloseUpdate[];
	/** Set when the current month needs funding (it may hold no rows: a month with nothing targeted); null otherwise. */
	funding: FundingSet | null;
}

/** The close was asked to read something that is not the settled store. */
export class CloseNotSettled extends Error {
	override readonly name = "CloseNotSettled";
}

/**
 * A month to close, or a close to compare, carries the budget block's
 * per-block keys for people and events (p1, e1: split-block.ts, "the next
 * pull may number them differently"). Held for others names people by them
 * and the checkpoint print hashes them, so a close written or compared with
 * them would flip a revision on a renumbering, or disagree with a close that
 * holds real ids, with no amount moved. Until K7 gives stable person ids the
 * close refuses such a book: the protected device stays blocked for it, and
 * the client reads `months` to say which.
 */
export class CloseNeedsStablePeople extends Error {
	override readonly name = "CloseNeedsStablePeople";
	constructor(readonly months: readonly MonthKey[]) {
		super("a month close with shared costs needs stable person ids");
	}
}

/**
 * A month the sealed closes could hold a close for has one in the vault that
 * did not open. The pass refuses: a close or revision over a missing close
 * would take its rules from today's. The client reads `months` to say which.
 */
export class CloseUnreadable extends Error {
	override readonly name = "CloseUnreadable";
	constructor(readonly months: readonly MonthKey[]) {
		super("a sealed month close could not be opened");
	}
}

function settledSnapshot(store: Store): Snapshot {
	if (typeof (store as { snapshot?: unknown }).snapshot !== "function")
		throw new CloseNotSettled("a month close reads the settled store only");
	return store.snapshot();
}

const none: MonthClosePass = { firstCloses: [], updates: [], funding: null };

function epoch(iso: string, what: string): number {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) throw new RangeError(`${what} is not a time`);
	return ms;
}

type Mark = { fromMonth: MonthKey; at: number };

/** The marks that reach a close and are newer than what it covers: the ones this pass counts. */
function unseenMarks(
	marks: readonly Mark[],
	close: Pick<MonthCloseRecord, "month" | "marksThrough">,
): Mark[] {
	const through =
		close.marksThrough === null
			? Number.NEGATIVE_INFINITY
			: epoch(close.marksThrough, "marksThrough");
	return marks.filter((m) => m.fromMonth <= close.month && m.at > through);
}

/**
 * Past the limit the marks count as one from the earliest month, stamped now
 * (the server's trigger does the same when it collapses them). Deliberately
 * not the server's count: this counts only the marks that reach this close and
 * are newer than what it covers, where the server counts every unprocessed
 * mark of the book, open-month edits included. The difference can change a
 * revision count, never an amount.
 */
function collapsed(marks: readonly Mark[], now: number): Mark[] {
	if (marks.length <= MARK_COLLAPSE_AT) return [...marks];
	return [{ fromMonth: Math.min(...marks.map((m) => m.fromMonth)), at: now }];
}

/** The newest time among marks that reach `month`, or null. */
function newestReaching(
	marks: readonly Mark[],
	month: MonthKey,
): number | null {
	const times = marks.filter((m) => m.fromMonth <= month).map((m) => m.at);
	return times.length === 0 ? null : Math.max(...times);
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Closes the months due, revises the closes whose summary moved and says what
 * a Limits month needs funded: the server's `ensureMonthsClosed` over a
 * device's settled book. Throws BudgetUnreadable (budget-book.ts) when the
 * book cannot be read (no budget block, a value this app does not know).
 */
export async function bookMonthClose(
	req: BookCloseRequest,
): Promise<MonthClosePass> {
	const db = settledSnapshot(req.store);
	const sealed = pinSealed(
		withCloseSource(req.sealed, req.closeSource ?? "table"),
	)?.();
	const sources = (closes: readonly MonthCloseRecord[]) =>
		storeBookSource(db, {
			userId: req.userId,
			sealed,
			hash: sha256Base64url,
			closes: closes.map(closeRowOf),
		});
	const bookId = bookOf(db, undefined)?.id;
	if (bookId === undefined) return none;
	if (req.closeSource === "sealed" && req.closes !== undefined)
		throw new TypeError(
			"closes come from the sealed set or the request, not both",
		);
	if (req.closeSource === "sealed" && !sealed?.monthCloses)
		throw new BudgetUnreadable("The sealed month closes are not ready");
	const closes = [
		...(sealed?.monthCloses
			? sealedClosesOf(sealed.monthCloses, bookId)
			: (req.closes ?? [])),
	].sort((a, b) => a.month - b.month);
	const loaded = (await loadBookFrom(sources(closes), { now: req.at }))?.loaded;
	if (!loaded) return none;
	if (sealed?.monthCloses) {
		const unreadable = closeGapMonths(
			sealed.monthCloses,
			bookId,
			loaded.input.startMonth,
		);
		if (unreadable.length > 0) throw new CloseUnreadable(unreadable);
	}
	const state = computeBook(loaded.input);
	const now = req.at.getTime();
	const marks = req.marks.map((m) => ({
		fromMonth: m.fromMonth,
		at: epoch(m.changedAt, "changedAt"),
	}));
	const current = loaded.input.currentMonth;
	const summaryOf = (month: MonthKey) =>
		closeSummary({
			input: loaded.input,
			state,
			month,
			currency: loaded.book.currency,
			events: loaded.splits.events,
			// A month with a shared cost is refused below, so none has a project.
			projects: {},
		});
	const checkpointOf = (month: MonthKey) =>
		closeCheckpoint(loaded, state, month);

	// Never at or before the newest sealed close: a past month is not closed again from today's rules.
	const newestSealed = closes.at(-1)?.month ?? Number.NEGATIVE_INFINITY;
	const due =
		current > loaded.input.startMonth
			? monthsFrom(loaded.input.startMonth, addMonths(current, -1)).filter(
					(m) => m > newestSealed,
				)
			: [];

	// Fail closed on per-block keys: from the first month with a splits effect
	// (the print covers every effect up to a month), wherever a sealed close
	// already lists people held for, and where the checkpoint it would store
	// names a row that is not the user's own (a shared cost with no rate has no
	// event, but its missing rate carries the block's key for the row).
	const own = ownRowIds(
		loaded.shareSide.entries.map((e) => e.id),
		db.list("expenses").map((e) => e.id),
	);
	const keyedRows = (month: MonthKey) => {
		const cp = checkpointOf(month);
		return [...cp.missingRates, ...cp.approximate].some(
			(r) => r.rowId !== undefined && !own.has(r.rowId),
		);
	};
	const firstEffect = Math.min(
		Number.POSITIVE_INFINITY,
		...loaded.input.splits.map((e) => e.month),
	);
	const keyed = [...new Set([...closes.map((c) => c.month), ...due])].filter(
		(m) =>
			m >= firstEffect ||
			(closes.find((c) => c.month === m)?.summary.held.length ?? 0) > 0 ||
			keyedRows(m),
	);
	if (keyed.length > 0)
		throw new CloseNeedsStablePeople(keyed.sort((a, b) => a - b));

	const updates = reviseCloses({
		closes,
		from: closes[0]?.month ?? current,
		summaryOf,
		checkpointOf,
		isLate: (close) =>
			lateOnly(
				{
					periods: loaded.periods,
					today: loaded.today,
					changes: collapsed(unseenMarks(marks, close), now).map(
						(m): ChangeDay => ({
							fromMonth: m.fromMonth,
							day: isoDateIn(new Date(m.at), loaded.row.timeZone),
							madeAt: m.at,
						}),
					),
				},
				close.month,
				epoch(close.closedAt, "closedAt"),
			),
		effect: {
			input: loaded.input,
			state,
			changeId: req.changeId,
			at: req.at.toISOString(),
		},
	}).flatMap((v): CloseUpdate[] => {
		const prior = v.close;
		// What the close now covers is the newest real mark, never the collapse's stamp of now.
		const newest = newestReaching(unseenMarks(marks, prior), prior.month);
		const through =
			newest !== null &&
			(prior.marksThrough === null ||
				newest > epoch(prior.marksThrough, "marksThrough"))
				? iso(newest)
				: prior.marksThrough;
		const covered = through !== prior.marksThrough;
		if (v.kind === "same" && !v.checkpointMoved && !covered) return [];
		const next: MonthCloseRecord = {
			...prior,
			summary: v.summary,
			checkpoint: v.checkpoint,
			marksThrough: through,
		};
		if (v.kind === "late")
			return [
				{
					kind: "late",
					close: {
						...next,
						lateEntries: req.lateEntries(prior.month, prior.closedAt),
					},
				},
			];
		if (v.kind === "revised")
			return [
				{
					kind: "revised",
					close: {
						...next,
						revision: prior.revision + 1,
						recalc: v.recalc ?? prior.recalc,
					},
				},
			];
		return [{ kind: "refreshed", close: next }];
	});

	const firstCloses = due.map(
		(month): MonthCloseRecord => ({
			month,
			closedAt: req.at.toISOString(),
			revision: 1,
			summary: summaryOf(month),
			checkpoint: checkpointOf(month),
			recalc: null,
			lateEntries: 0,
			marksThrough: ((n) => (n === null ? null : iso(n)))(
				newestReaching(marks, month),
			),
		}),
	);

	const records = new Map(closes.map((c) => [c.month, c] as const));
	for (const u of updates) records.set(u.close.month, u.close);
	for (const c of firstCloses) records.set(c.month, c);
	const funding = await fundingOf(
		db,
		req,
		loaded,
		sources([...records.values()].sort((a, b) => a.month - b.month)),
	);
	return { firstCloses, updates, funding };
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadBookFrom>>>["loaded"];

/**
 * The PLAN_FUND rows the current month opens with, or null. The month has none
 * yet is the one condition (the domain's `needsFunding`, which counts every
 * funding row of the month, mid-month included), so a pass that revises a
 * closed month, or runs on an already funded one, funds nothing. Funding is
 * for the current month alone, from its own view over the closes this pass
 * made.
 */
async function fundingOf(
	db: Snapshot,
	req: BookCloseRequest,
	loaded: Loaded,
	source: ReturnType<typeof storeBookSource>,
): Promise<FundingSet | null> {
	const current = loaded.input.currentMonth;
	const head = {
		fundingSource: loaded.row.fundingSource,
		planFundFrom: loaded.row.planFundFrom,
		current,
	};
	if (!needsFunding(head, 0)) return null;
	const funded = db
		.list("budgetMovements")
		.filter(
			(m) =>
				m.bookId === loaded.row.id &&
				MONTH_FUNDING_KINDS.some((kind) => kind === m.kind) &&
				m.month === current,
		).length;
	if (!needsFunding(head, funded)) return null;
	const view = await monthViewFrom(
		monthSourceOf(db, undefined, source),
		req.at,
	);
	if (!view) return null;
	return { month: current, rows: planFundRows(view.dto.groups) };
}
