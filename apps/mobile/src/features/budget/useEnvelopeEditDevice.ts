import { useCallback } from "react";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import type { UndoResult } from "@/features/entry/queue";
import { useSettleToast } from "@/features/recurring/useSettle";
import { useServerWritesFlag } from "@/features/write/useServerWritesFlag";
import {
	type EnvelopeEditDevice,
	type EnvelopeEditSettled,
	undoEnvelopeEditOnDevice,
} from "./deviceEnvelopeEdits";
import { cachedEnvelopeEdits, envelopeEditsOn } from "./envelopeEditFlag";

// What the envelope edit sheets (set a target, rename or regroup) need to
// write through the phone's outbox: the device (the dev flag, the engine and
// the server's word on envelopeEdits; any one missing and the sheet writes
// online as it always did) and the toast that ends a write.

const EDITS_FLAG = { cached: cachedEnvelopeEdits, ask: envelopeEditsOn };

/**
 * The device's write side for envelope edits, or null: the dev flag is off, no
 * engine runs yet, or nothing is signed in. While the sheet is open it reads
 * the server's word (the last answer first, so an offline phone decides at
 * once) into `envelopeEdits`. The engine is asked either way: with the switch
 * off it answers online, or busy (blocked) while an edit of the envelope is
 * still on the phone, so an online write never goes ahead of one.
 */
export function useEnvelopeEditDevice(
	active: boolean,
): EnvelopeEditDevice | null {
	const { api, local } = useSession();
	const writes = api ? deviceWrites(api) : null;
	const on = useServerWritesFlag(active, EDITS_FLAG);
	return api && local && writes
		? { api, outbox: local.outbox, writes, envelopeEdits: on }
		: null;
}

/** What the device queued or sent: the answers a toast is made for. */
export type EnvelopeEnded = Extract<
	EnvelopeEditSettled,
	{ settled: "synced" | "queued" | "parked" | "unchanged" }
>;

/**
 * Ends an edit the device answered: the toast (Undo takes it out of the
 * outbox while it waits, or back through the server once sent, see
 * `undoEnvelopeEditOnDevice`). An edit with nothing to write (`unchanged`) ends
 * with no toast. Refusals, busy and blocked are the sheet's to say. An undo
 * that must wait for a newer edit reads as one that could not be made.
 */
export function useEnvelopeEditEnd() {
	const settled = useSettleToast();
	return useCallback(
		(
			answer: EnvelopeEnded,
			done: {
				device: EnvelopeEditDevice;
				/** The envelope's name, for the toast of an edit waiting on the phone. */
				title: string;
				/** The sentence for an edit the server has. */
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
				undo: async (clientId): Promise<UndoResult> => {
					const result = await undoEnvelopeEditOnDevice({
						device: done.device,
						clientId,
					});
					return result === "newer_first" ? "failed" : result;
				},
			});
		},
		[settled],
	);
}

/** An answer of the device's queue (the API's own answers have no `settled`). */
export const isEnvelopeAnswer = (out: object): out is EnvelopeEnded =>
	"settled" in out && (out as { settled: unknown }).settled !== "online";
