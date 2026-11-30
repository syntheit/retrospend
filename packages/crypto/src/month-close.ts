// Sealed month close records (docs/roadmap/slice-device-month-close.md, PR3):
// the record ids of the close, its acknowledgement and the plan funding rows.
// This file is the one owner of
//   - the label each kind of id leads with;
//   - the four derivations;
//   - the check that a month is a month.
// The entity numbers and collections are in vault-entities.ts, the id key in
// keys.ts (`monthCloseIdKey`, subkey 2 of rs.ak.v1). The payload shapes and
// open-time checks are the engine's (packages/engine/src/month-close-records.ts):
// a close carries the contract's summary, and this package does not depend on
// the contract. Nothing here stores or sends anything.
//
// Record id (framing in derived-ids.ts)
//   close         parts = "close",     bookId, month
//   ack           parts = "ack",       bookId, month
//   plan batch    parts = "plan-fund", bookId, month
//   plan row      parts = "plan-fund", bookId, month, envelopeId
// `month` is the YYYYMM key as decimal text. Every part is length-prefixed and
// the first is the label, so a close never names an ack or a funding record
// whatever the book id and the envelope id are, and a batch never names a row.
// The id is a keyed hash, so the server cannot recompute it or tell which book
// or month it is about; it sees that a record exists and when it was written
// (the threat model note in docs/security/threat-model.md).
import { derivedId } from "./derived-ids";
import { bad } from "./errors";
import type { Primitives } from "./primitives";

/** The leading part of each kind of id. Never reused for another kind, never changed. */
export const MONTH_CLOSE_LABELS = {
	close: "close",
	ack: "ack",
	planFund: "plan-fund",
} as const;

/** YYYYMM, as the budget's month key: a year 1900 to 2999 and a month 1 to 12. */
export const isMonthKey = (month: unknown): month is number =>
	typeof month === "number" &&
	Number.isInteger(month) &&
	month >= 190001 &&
	month <= 299912 &&
	month % 100 >= 1 &&
	month % 100 <= 12;

const monthText = (month: number): string => {
	if (!isMonthKey(month)) bad();
	return String(month);
};

/** The id of the close of `bookId` for `month`. */
export const monthCloseId = (
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	month: number,
): string =>
	derivedId(p, idKey, [MONTH_CLOSE_LABELS.close, bookId, monthText(month)]);

/** The id of the acknowledgement of that close. */
export const monthCloseAckId = (
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	month: number,
): string =>
	derivedId(p, idKey, [MONTH_CLOSE_LABELS.ack, bookId, monthText(month)]);

/** The batch id of the plan funding a month opens with. */
export const planFundBatchId = (
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	month: number,
): string =>
	derivedId(p, idKey, [MONTH_CLOSE_LABELS.planFund, bookId, monthText(month)]);

/** The id of the plan funding row of one envelope in that month's batch. */
export const planFundRowId = (
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	month: number,
	envelopeId: string,
): string =>
	derivedId(p, idKey, [
		MONTH_CLOSE_LABELS.planFund,
		bookId,
		monthText(month),
		envelopeId,
	]);
