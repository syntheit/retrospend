// What the protection screens call (the frozen "Phone wiring interfaces"). The
// wiring layer implements it and provides it here; with none provided, no
// screen offers to turn protection on or off.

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
	/**
	 * The server says protection was turned off on another phone. Nothing
	 * follows from that until the person confirms it here (`sendOn`): until then
	 * the account stays protected on this phone and keeps everything. `unsent`:
	 * the person's own changes only this phone has.
	 */
	turnedOffElsewhere(): { unsent: number } | null;
	/**
	 * The person confirmed it with the password: sends the changes only this
	 * phone has, and the account is an ordinary one here. What the server
	 * refuses is among `issues`. Called again, it goes on where it stopped.
	 */
	sendOn(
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
	retry(id: string): Promise<TurnResult>;
	discard(id: string): Promise<void>;
	subscribe(listener: () => void): () => void;
}

export const ProtectionLifecycleContext =
	createContext<ProtectionLifecycle | null>(null);

export const useLifecycle = (): ProtectionLifecycle | null =>
	useContext(ProtectionLifecycleContext);
