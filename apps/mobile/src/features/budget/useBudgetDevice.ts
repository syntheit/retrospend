import { useCallback } from "react";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { useSettleToast } from "@/features/recurring/useSettle";
import { useServerWritesFlag } from "@/features/write/useServerWritesFlag";
import {
	type MovementDevice,
	type MovementSettled,
	undoMovementOnDevice,
} from "./deviceMovements";
import { budgetMovesOn, cachedBudgetMoves } from "./movementFlag";

// What the envelope sheets need to write a movement through the phone's
// outbox: the device (the dev flag, the engine and the server's word on
// budgetMoves; any one missing and the sheet writes online as it always did)
// and the toast that ends a write.

const MOVES_FLAG = { cached: cachedBudgetMoves, ask: budgetMovesOn };

/**
 * The device's write side for assign, move and cover, or null: the dev flag
 * is off, no engine runs yet, nothing is signed in, or the server does not say
 * it takes them. While the sheet is open it reads the server's word (the last
 * answer first, so an offline phone decides at once).
 */
export function useBudgetDevice(active: boolean): MovementDevice | null {
	const { api, local } = useSession();
	const writes = api ? deviceWrites(api) : null;
	const on = useServerWritesFlag(active, MOVES_FLAG);
	return api && local && writes && on
		? { api, outbox: local.outbox, writes, budgetMoves: true }
		: null;
}

/** What the device queued or sent: the answers a toast is made for. */
export type MovementEnded = Extract<
	MovementSettled,
	{ settled: "synced" | "queued" | "parked" | "unchanged" }
>;

/**
 * Ends a movement the device answered: the toast (Undo takes it out of the
 * outbox while it waits, or back through the server once sent, see
 * `undoMovementOnDevice`). A write with nothing to write (`unchanged`) ends
 * with no toast. Refusals, busy and blocked are the sheet's to say.
 */
export function useBudgetEnd() {
	const settled = useSettleToast();
	return useCallback(
		(
			answer: MovementEnded,
			done: {
				device: MovementDevice;
				/** The envelope's name, for the toast of a write waiting on the phone. */
				title: string;
				/** The sentence for a write the server has. */
				message: string;
				onChanged: () => void;
			},
		) => {
			if (answer.settled === "unchanged") return;
			settled(answer, {
				device: done.device,
				title: done.title,
				synced: done.message,
				onChanged: done.onChanged,
				undo: (clientId) =>
					undoMovementOnDevice({ device: done.device, clientId }),
			});
		},
		[settled],
	);
}

/** An answer of the device's queue (the API's own answers have no `settled`). */
export const isMovementAnswer = (out: object): out is MovementEnded =>
	"settled" in out && (out as { settled: unknown }).settled !== "online";
