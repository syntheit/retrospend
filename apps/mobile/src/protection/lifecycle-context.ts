// What the protection screens call (the frozen "Phone wiring interfaces"). The
// wiring layer implements it and provides it here; with none provided, no
// screen offers to turn protection on or off.
import type { PreviewResult } from "@retrospend/api-contract";
import type { Progress, TurnResult } from "@retrospend/device-account/turn";
import type { Issue } from "@retrospend/device-server";
import { createContext, useContext } from "react";

export type {
	Progress,
	TurnOnStep,
	TurnResult,
} from "@retrospend/device-account/turn";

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
	// Both or neither: nothing of it shows without both.
	/**
	 * The server says protection was turned off on another phone. Nothing
	 * follows from that until the person confirms it here (`sendOn`): until then
	 * the account stays protected on this phone and keeps everything. `unsent`:
	 * the person's own changes only this phone has.
	 */
	turnedOffElsewhere?(): { unsent: number } | null;
	/**
	 * The person confirmed it with the password: sends the changes only this
	 * phone has, and the account is an ordinary one here. What the server
	 * refuses is among `issues`. Called again, it goes on where it stopped.
	 */
	sendOn?(
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult>;
	/** A readable copy, made on the phone. */
	exportData(): Promise<{ uri: string }>;
	status(): {
		/**
		 * `confirming`: a turn-off was sent and its answer never came. The
		 * records can be read, and nothing can be changed until the server says
		 * how it ended.
		 */
		sync: "ok" | "syncing" | "offline" | "locked" | "confirming";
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
	/** What keeping a set-aside choice changes, or the code of why it cannot be kept. Writes nothing. */
	previewKeep(
		id: string,
	): Promise<
		{ ok: true; diff: PreviewResult } | { ok: false; detail?: string }
	>;
	/** Takes a kept choice out again and lists it once more. */
	undoKeep(token: string): Promise<TurnResult>;
	/** `kind` as for `retry`. */
	discard(id: string, kind: Issue["kind"]): Promise<"done" | "not_listed">;
	subscribe(listener: () => void): () => void;
}

export const ProtectionLifecycleContext =
	createContext<ProtectionLifecycle | null>(null);

export const useLifecycle = (): ProtectionLifecycle | null =>
	useContext(ProtectionLifecycleContext);
