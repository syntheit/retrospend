/** The interfaces between the phone's packages are device-sync's; these are the ones this package provides or takes. */
import type { DiscardRefused } from "@retrospend/device-sync";
import type { Handlers, ProtectedStore } from "@retrospend/device-sync/types";

export type {
	Action,
	DeviceDb,
	FullRow,
	Handlers,
	Outcome,
	ProtectedStore,
	Refusal,
	UnreadableWhy,
} from "@retrospend/device-sync/types";
export type { Discarding, Issue } from "./sync-next";

/** The part of the protected store the local router uses, and what a screen has to know of what it reads there. */
export type PersonalStore = Pick<
	ProtectedStore,
	"read" | "write" | "sync" | "isPartial" | "notes" | "report" | "onChange"
>;

/** Why a budget move may not be kept now (check-move.ts). */
export type MoveRefusal =
	| "not_enough_left"
	| "not_overspent"
	| "month_closed"
	| "not_found"
	| "invalid"
	| "no_book";
/** Why keeping what a restored server lost is refused: a move's check, or device-sync's own (keep.ts, which gives them as text). */
export type KeepRefusal = MoveRefusal | "changed_since" | "cannot_keep";
/** The name of the error a refused discard rejects with. */
export type DiscardRefusal = DiscardRefused["name"];

/** One personal route run against a device database. */
export type HandlerCall = Parameters<Handlers["run"]>[1];
