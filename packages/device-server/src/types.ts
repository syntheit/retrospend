/** The interfaces between the phone's packages are device-sync's; these are the ones this package provides or takes. */
import type { Handlers, ProtectedStore } from "@retrospend/device-sync/types";

export type {
	Action,
	DeviceDb,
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
	"read" | "write" | "sync" | "isPartial" | "notes" | "report" | "onChange"
>;

/** One personal route run against a device database. */
export type HandlerCall = Parameters<Handlers["run"]>[1];
