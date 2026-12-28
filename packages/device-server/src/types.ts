/** The interfaces between the phone's packages are device-sync's; these are the ones this package provides or takes. */
import type { DiscardRefused } from "@retrospend/device-sync";
import type { Handlers, ProtectedStore } from "@retrospend/device-sync/types";
import type { Money } from "@retrospend/domain/money-minor";

export type {
	Action,
	DeviceDb,
	Discarded,
	Discarding,
	FullRow,
	Handlers,
	Issue,
	Outcome,
	ProtectedStore,
	Refusal,
	UnreadableWhy,
} from "@retrospend/device-sync/types";

/** The part of the protected store the local router uses, and what a screen has to know of what it reads there. */
export type PersonalStore = Pick<
	ProtectedStore,
	| "read"
	| "unreadCategoryOf"
	| "write"
	| "answerTo"
	| "sync"
	| "isPartial"
	| "notes"
	| "report"
	| "onChange"
>;

/** What the preview of a kept choice says beside its figures: each account and envelope that holds something else after it. */
export interface KeptChoiceDetail {
	kind: "sync.keep";
	result: {
		accounts: {
			accountId: string;
			name: string;
			before: Money;
			after: Money;
		}[];
		/** `month` (YYYYMM): the month that moves, when it is not the current one. */
		envelopes: {
			id: string;
			name: string;
			month?: number;
			before: Money;
			after: Money;
		}[];
	};
}

/** Why a budget move may not be kept now (check-move.ts). */
export type MoveRefusal =
	| "not_enough_left"
	| "month_closed"
	| "not_found"
	| "invalid"
	| "no_book"
	| "make_again";
/** Why keeping what a restored server lost is refused: a move's check, or device-sync's own (keep.ts, which gives them as text). */
export type KeepRefusal =
	| MoveRefusal
	| "changed_since"
	| "cannot_keep"
	| "cannot_retry"
	| "record_unreadable"
	| "not_listed";
/** Why a kept choice is not taken out again: a newer change (`changed_since`), something that uses it by now, or a token that is none. */
export type UndoKeepRefusal = "undo_not_valid" | "still_used";
/** The name of the error a refused discard rejects with. */
export type DiscardRefusal = DiscardRefused["name"];

/** One personal route run against a device database. */
export type HandlerCall = Parameters<Handlers["run"]>[1];
