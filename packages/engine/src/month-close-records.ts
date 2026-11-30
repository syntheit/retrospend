/**
 * The payloads of the sealed month close records (docs/roadmap/slice-device-
 * month-close.md, PR3) and their open-time checks. This file is the one owner
 * of three payload shapes and their schema versions:
 *
 * - the close (entity 3): {bookId, month, mode, closedAt, revision, summary,
 *   checkpoint, recalc, lateEntries, marksThrough};
 * - the acknowledgement (entity 4): {bookId, month, ackRevision, acknowledgedAt};
 * - a plan funding row (entity 5, schema version 1): {kind, bookId, month,
 *   envelopeId, batchId, minor}.
 *
 * Why it is the engine's and not @retrospend/crypto's, where the frozen value
 * payload is: a close carries the contract's summary, whose one owner is
 * `monthCloseSummarySchema` (api-contract close-owed.ts), and the crypto
 * package does not depend on the contract. The ids are crypto's
 * (month-close.ts there); the ack rule is the domain's (envelope/month-ack.ts).
 *
 * Each reader is the open-time check: `read*` takes what `openRecord` returned
 * for the id the caller derived, and the payload counts only when it is well
 * formed (exactly its fields, safe integers, real dates and instants) and its
 * bookId and month (and envelope) equal what the caller expected. Anything
 * else is null and the caller treats the record as missing, never adopted
 * (fail closed). Each `*Record` builder refuses a payload its reader would
 * refuse, so nothing is sealed that cannot be read back.
 *
 * Deferred to the K9 client (named in the plan): the general budget movement
 * payload for the kinds that take client ids, and the client's own checks that
 * a record id equals the id derived for its payload (`close-sealed.ts` does it
 * for closes and acks on the read path).
 */
import { monthCloseSummarySchema } from "@retrospend/api-contract/budget";
import {
	CryptoError,
	canonicalJson,
	isIdText,
	isIsoDate,
	isIsoInstant,
	isMonthKey,
	type Json,
	type OpenedRecord,
} from "@retrospend/crypto";
import type { StoredCheckpoint } from "@retrospend/domain/envelope/checkpoint";
import type { AckState } from "@retrospend/domain/envelope/month-ack";
import type {
	MonthCloseSummary,
	Recalc,
} from "@retrospend/domain/envelope/month-close";
import type { MonthKey } from "@retrospend/domain/envelope/types";

/** The one way this file refuses a payload that would not read back: the crypto package's `invalid_input`. */
const bad = (): never => {
	throw new CryptoError("invalid_input");
};

export const MONTH_CLOSE_SCHEMA_VERSION = 1;
export const MONTH_CLOSE_ACK_SCHEMA_VERSION = 1;
export const PLAN_FUND_ROW_SCHEMA_VERSION = 1;

/**
 * A sealed close as the vault holds it (the payload fields of entity 3, less
 * the book id and mode). The one shape of an existing close and of what the
 * month close returns, so a record handed back in is read as it was written.
 */
export interface MonthCloseRecord {
	month: MonthKey;
	/** ISO instant of the first close. */
	closedAt: string;
	/** A revision of the numbers (not a version of the record): 1 at the first close. */
	revision: number;
	summary: MonthCloseSummary;
	checkpoint: StoredCheckpoint | null;
	recalc: Recalc | null;
	lateEntries: number;
	/**
	 * ISO instant: the newest `changedAt` of a mark this summary already
	 * covers. A pass counts only marks newer than it, as the server sees only
	 * the marks a run has not yet deleted. Null: none covered.
	 */
	marksThrough: string | null;
}

export const CLOSE_MODES = ["AUTO", "USER"] as const;
export type CloseMode = (typeof CLOSE_MODES)[number];

export interface MonthClosePayload extends MonthCloseRecord {
	bookId: string;
	/** Who closed it: the server's MonthCloseMode. A device close is AUTO. */
	mode: CloseMode;
}

export interface MonthCloseAckPayload extends AckState {
	bookId: string;
	month: MonthKey;
}

export interface PlanFundRowPayload {
	kind: "PLAN_FUND";
	bookId: string;
	month: MonthKey;
	/** The envelope funded (toEnvelopeId of the movement). */
	envelopeId: string;
	/** The batch the row belongs to (`planFundBatchId`), the same for every row of one month. */
	batchId: string;
	/** Book-currency integer minor units, above zero: an envelope with no need gets no row. */
	minor: number;
}

type Fields = Record<string, unknown>;
type Record_ = { [key: string]: Json };

const isObject = (v: unknown): v is Fields =>
	v !== null && typeof v === "object" && !Array.isArray(v);

/** The object when its keys are exactly `required` plus any of `optional`, else null. */
function withFields(
	v: unknown,
	required: readonly string[],
	optional: readonly string[] = [],
): Fields | null {
	if (!isObject(v)) return null;
	const names = Object.keys(v);
	if (!required.every((n) => names.includes(n))) return null;
	const allowed = new Set([...required, ...optional]);
	return names.every((n) => allowed.has(n)) ? v : null;
}

const isInt = (v: unknown): v is number =>
	typeof v === "number" && Number.isSafeInteger(v);
const isCount = (v: unknown): v is number => isInt(v) && v >= 0;
const isRevision = (v: unknown): v is number => isInt(v) && v >= 1;

const isMinorMap = (v: unknown): v is Record<string, number> =>
	isObject(v) && Object.values(v).every(isInt);

const TOTALS = [
	"fronted",
	"forgiven",
	"moneyIn",
	"assigned",
	"overspent",
	"returned",
	"oldDebtsPaid",
	"returnedByPeople",
] as const;

/** The stored checkpoint of a close, exactly as `checkpointAt` makes it, or null. */
function readCheckpointOf(v: unknown): StoredCheckpoint | null {
	const r = withFields(v, [
		"v",
		"month",
		"carry",
		"totals",
		"missingRates",
		"approximate",
		"print",
	]);
	if (!r) return null;
	if (r.v !== 1 || !isMonthKey(r.month) || !isMinorMap(r.carry)) return null;
	if (typeof r.print !== "string") return null;
	const totals = withFields(r.totals, TOTALS);
	if (!totals || !TOTALS.every((k) => isInt(totals[k]))) return null;
	if (!Array.isArray(r.missingRates) || !Array.isArray(r.approximate))
		return null;
	const missingRates: StoredCheckpoint["missingRates"] = [];
	for (const m of r.missingRates) {
		const row = withFields(m, ["currency", "rateType", "date"], ["rowId"]);
		if (
			!row ||
			typeof row.currency !== "string" ||
			!(row.rateType === null || typeof row.rateType === "string") ||
			!isIsoDate(row.date) ||
			!(row.rowId === undefined || typeof row.rowId === "string")
		)
			return null;
		missingRates.push({
			currency: row.currency,
			rateType: row.rateType,
			date: row.date,
			...(row.rowId === undefined ? {} : { rowId: row.rowId }),
		});
	}
	const approximate: StoredCheckpoint["approximate"] = [];
	for (const a of r.approximate) {
		const row = withFields(a, ["rowId", "date"]);
		if (!row || typeof row.rowId !== "string" || !isIsoDate(row.date))
			return null;
		approximate.push({ rowId: row.rowId, date: row.date });
	}
	return {
		v: 1,
		month: r.month,
		carry: { ...r.carry },
		totals: Object.fromEntries(
			TOTALS.map((k) => [k, totals[k] as number]),
		) as StoredCheckpoint["totals"],
		missingRates,
		approximate,
		print: r.print,
	};
}

/** What a revision after the window did to today's numbers, exactly as `effectToday` makes it, or null. */
function readRecalcOf(v: unknown): Recalc | null {
	const r = withFields(v, [
		"changeId",
		"at",
		"earliestMonth",
		"toAssign",
		"envelopes",
	]);
	if (
		!r ||
		typeof r.changeId !== "string" ||
		!isIsoInstant(r.at) ||
		!isMonthKey(r.earliestMonth) ||
		!isInt(r.toAssign) ||
		!Array.isArray(r.envelopes)
	)
		return null;
	const envelopes: Recalc["envelopes"] = [];
	for (const e of r.envelopes) {
		const row = withFields(e, ["id", "delta"]);
		if (!row || typeof row.id !== "string" || !isInt(row.delta)) return null;
		envelopes.push({ id: row.id, delta: row.delta });
	}
	return {
		changeId: r.changeId,
		at: r.at,
		earliestMonth: r.earliestMonth,
		toAssign: r.toAssign,
		envelopes,
	};
}

/**
 * The summary, by the contract's own schema (the one owner of its shape): it
 * must parse, and parsing must change nothing (the schema drops a field it
 * does not know, which a close must not carry), so the parsed value and the
 * input print the same.
 */
function readSummaryOf(v: unknown): MonthCloseSummary | null {
	const parsed = monthCloseSummarySchema.safeParse(v);
	if (!parsed.success) return null;
	try {
		if (canonicalJson(parsed.data as Json) !== canonicalJson(v as Json))
			return null;
	} catch {
		return null;
	}
	return parsed.data;
}

const CLOSE_FIELDS = [
	"bookId",
	"month",
	"mode",
	"closedAt",
	"revision",
	"summary",
	"checkpoint",
	"recalc",
	"lateEntries",
	"marksThrough",
] as const;

/** The one reading of a close payload: its fields, each of its type, nothing else. */
function readClosePayload(v: unknown): MonthClosePayload | null {
	const r = withFields(v, CLOSE_FIELDS);
	if (
		!r ||
		!isIdText(r.bookId) ||
		!isMonthKey(r.month) ||
		!CLOSE_MODES.includes(r.mode as CloseMode) ||
		!isIsoInstant(r.closedAt) ||
		!isRevision(r.revision) ||
		!isCount(r.lateEntries) ||
		!(r.marksThrough === null || isIsoInstant(r.marksThrough))
	)
		return null;
	const summary = readSummaryOf(r.summary);
	if (!summary || summary.month !== r.month) return null;
	const checkpoint =
		r.checkpoint === null ? null : readCheckpointOf(r.checkpoint);
	if (r.checkpoint !== null && (!checkpoint || checkpoint.month !== r.month))
		return null;
	const recalc = r.recalc === null ? null : readRecalcOf(r.recalc);
	if (r.recalc !== null && !recalc) return null;
	return {
		bookId: r.bookId,
		month: r.month,
		mode: r.mode as CloseMode,
		closedAt: r.closedAt,
		revision: r.revision,
		summary,
		checkpoint,
		recalc,
		lateEntries: r.lateEntries,
		marksThrough: r.marksThrough as string | null,
	};
}

/** The close as the record `sealRecord` takes. `invalid_input` for a payload that would not read back. */
export function monthCloseRecord(payload: MonthClosePayload): Record_ {
	if (readClosePayload(payload) === null) bad();
	return { ...payload } as unknown as Record_;
}

/**
 * The close of `expected.bookId` for `expected.month`, or null (missing) when
 * the record is of another schema version, is not well formed, or names
 * another book or month than the id the caller derived.
 */
export function readMonthClose(
	opened: OpenedRecord,
	expected: { bookId: string; month: MonthKey },
): MonthClosePayload | null {
	if (opened.schemaVersion !== MONTH_CLOSE_SCHEMA_VERSION) return null;
	const payload = readClosePayload(opened.record);
	if (payload === null) return null;
	if (payload.bookId !== expected.bookId || payload.month !== expected.month)
		return null;
	return payload;
}

const ACK_FIELDS = ["bookId", "month", "ackRevision", "acknowledgedAt"];

function readAckPayload(v: unknown): MonthCloseAckPayload | null {
	const r = withFields(v, ACK_FIELDS);
	if (
		!r ||
		!isIdText(r.bookId) ||
		!isMonthKey(r.month) ||
		!isRevision(r.ackRevision) ||
		!isIsoInstant(r.acknowledgedAt)
	)
		return null;
	return {
		bookId: r.bookId,
		month: r.month,
		ackRevision: r.ackRevision,
		acknowledgedAt: r.acknowledgedAt,
	};
}

/** The ack as the record `sealRecord` takes. `invalid_input` for a payload that would not read back. */
export function monthCloseAckRecord(payload: MonthCloseAckPayload): Record_ {
	if (readAckPayload(payload) === null) bad();
	return { ...payload };
}

/** The ack of `expected.bookId` for `expected.month`, or null (missing) as for `readMonthClose`. */
export function readMonthCloseAck(
	opened: OpenedRecord,
	expected: { bookId: string; month: MonthKey },
): MonthCloseAckPayload | null {
	if (opened.schemaVersion !== MONTH_CLOSE_ACK_SCHEMA_VERSION) return null;
	const payload = readAckPayload(opened.record);
	if (payload === null) return null;
	if (payload.bookId !== expected.bookId || payload.month !== expected.month)
		return null;
	return payload;
}

const PLAN_FUND_FIELDS = [
	"kind",
	"bookId",
	"month",
	"envelopeId",
	"batchId",
	"minor",
];

function readPlanFundPayload(v: unknown): PlanFundRowPayload | null {
	const r = withFields(v, PLAN_FUND_FIELDS);
	if (!r) return null;
	if (
		r.kind !== "PLAN_FUND" ||
		!isIdText(r.bookId) ||
		!isMonthKey(r.month) ||
		!isIdText(r.envelopeId) ||
		!isIdText(r.batchId) ||
		!isInt(r.minor) ||
		r.minor <= 0
	)
		return null;
	return {
		kind: "PLAN_FUND",
		bookId: r.bookId,
		month: r.month,
		envelopeId: r.envelopeId,
		batchId: r.batchId,
		minor: r.minor,
	};
}

/** A funding row as the record `sealRecord` takes. `invalid_input` for a payload that would not read back. */
export function planFundRowRecord(payload: PlanFundRowPayload): Record_ {
	if (readPlanFundPayload(payload) === null) bad();
	return { ...payload };
}

/**
 * The funding row of `expected.envelopeId` in `expected.month`, or null
 * (missing). `expected.batchId` is the batch id the caller derived for the
 * month: a row naming another batch is not part of this funding.
 */
export function readPlanFundRow(
	opened: OpenedRecord,
	expected: {
		bookId: string;
		month: MonthKey;
		envelopeId: string;
		batchId: string;
	},
): PlanFundRowPayload | null {
	if (opened.schemaVersion !== PLAN_FUND_ROW_SCHEMA_VERSION) return null;
	const payload = readPlanFundPayload(opened.record);
	if (payload === null) return null;
	if (
		payload.bookId !== expected.bookId ||
		payload.month !== expected.month ||
		payload.envelopeId !== expected.envelopeId ||
		payload.batchId !== expected.batchId
	)
		return null;
	return payload;
}
