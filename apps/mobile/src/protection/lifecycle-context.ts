// What the protection screens call (the frozen "Phone wiring interfaces"). The
// wiring layer implements it and provides it here; with none provided, no
// screen offers to turn protection on or off.
import type { PreviewResult } from "@retrospend/api-contract";
import type {
	Progress,
	Refused,
	Settled,
	TurnResult,
	WithoutPreview,
} from "@retrospend/device-account/turn";
import type { Discarded, Issue } from "@retrospend/device-server";
import type { Accepted } from "@retrospend/device-sync/types";
import { createContext, useContext } from "react";

export type {
	Progress,
	Settled,
	TurnOnStep,
	TurnResult,
	WithoutPreview,
} from "@retrospend/device-account/turn";

/**
 * What the person can do here about a turn-off made elsewhere.
 * - `confirm`: end protection here, as the server says it ended.
 * - `accept`: the same, though records were lost and this phone may have some.
 * - `again`: that, and protection was turned on again since: go on with the new
 *   data.
 * - `lacking`: end protection here, though this phone has uploads that the one
 *   which turned it off did not know of.
 * - `lackingAgain`: that, and protection was turned on again since.
 * - `leave`: nothing proves it and this phone holds rows, so all that is left is
 *   the export and signing out.
 */
export type WayOut =
	| "confirm"
	| "accept"
	| "again"
	| "lacking"
	| "lackingAgain"
	| "leave";

/** Whether protection stays on: this phone goes on in the vault of now, and the server reads nothing new. */
export const goesOnProtected = (way: WayOut | null | undefined): boolean =>
	way === "again" || way === "lackingAgain";

export interface ProtectionLifecycle {
	/** Resumes by itself after a restart. */
	turnOn(
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult>;
	turnOff(
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult>;
	resumable(): Promise<null | "on" | "off">;
	/**
	 * The direction of a switch that was sent, may still land and is not known to
	 * have. Until that is settled the server's word that the account is not there
	 * yet proves nothing. Rejects when nobody can tell.
	 */
	unsettled(): Promise<null | "on" | "off">;
	/**
	 * Tries to settle that, and switches nothing. `retry`: no answer, or not now.
	 * `password`: of a turn-off, only a run can, for which the person types it.
	 */
	settle(): Promise<Settled>;
	/** What turning off without the lost records changes, or why that can't be said. Writes nothing. */
	previewWithout?(): Promise<{ ok: true; preview: WithoutPreview } | Refused>;
	/** After the person saw that (`seen`: its digest) and typed the password. */
	turnOffWithout?(
		seen: string,
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult>;
	// Both or neither: nothing of it shows without both.
	/**
	 * The server says protection was turned off on another phone. Nothing
	 * follows from that until the person confirms it here (`sendOn`): until then
	 * the account stays protected on this phone and keeps everything. `unsent`:
	 * the person's own changes only this phone has. Also when it was turned on
	 * again and this phone can't follow by itself (`again`).
	 */
	turnedOffElsewhere?(): { unsent: number; way: WayOut } | null;
	/**
	 * The person confirmed it with the password: sends the changes only this
	 * phone has, and the account is an ordinary one here. What the server
	 * refuses is among `issues`. Called again, it goes on where it stopped.
	 * `how`: what the person was told and said yes to (every way but `confirm`).
	 */
	sendOn?(
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
		how?: Accepted,
	): Promise<TurnResult>;
	/** A readable copy, made on the phone. `records`: with every row as it is too, for an account that lost some. */
	exportData(how?: { records: true }): Promise<{ uri: string }>;
	/** Whether the open rows may lack some (ProtectedStore.isPartial). */
	isPartial?(): Promise<boolean>;
	status(): {
		/**
		 * `confirming`: a turn-off was sent and its answer never came. The
		 * records can be read, and nothing can be changed until the server says
		 * how it ended.
		 */
		sync: "ok" | "syncing" | "offline" | "locked" | "full" | "confirming";
		issues: number;
		lastSyncedAt: string | null;
	};
	issues(): Promise<Issue[]>;
	/**
	 * `kind`: what the list said of this id when the person looked, as one id can
	 * be two issues. `not_listed` when it is no longer that one: nothing is done.
	 * Of a kept choice, `undo` is the token that takes it out again.
	 */
	retry(
		id: string,
		kind: Issue["kind"],
	): Promise<TurnResult & { undo?: string }>;
	/** What keeping a set-aside choice changes, or the code of why it cannot be kept. Writes nothing. Of an account that is not protected any more, the server's own dry run. */
	previewKeep(
		id: string,
	): Promise<
		{ ok: true; diff: PreviewResult } | { ok: false; detail?: string }
	>;
	/** Takes a kept choice out again and lists it once more. */
	undoKeep(token: string): Promise<TurnResult>;
	/** `kind` as for `retry`. `seen`: of a `check_balance`, what the list carried of it; `changed_since` when the balance is another one by now. */
	discard(id: string, kind: Issue["kind"], seen?: string): Promise<Discarded>;
	subscribe(listener: () => void): () => void;
}

export const ProtectionLifecycleContext =
	createContext<ProtectionLifecycle | null>(null);

export const useLifecycle = (): ProtectionLifecycle | null =>
	useContext(ProtectionLifecycleContext);
