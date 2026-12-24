// What the protection screens call (the frozen "Phone wiring interfaces"). The
// wiring layer implements it and provides it here; with none provided, no
// screen offers to turn protection on or off.
import type { Issue } from "@retrospend/device-server";
import { createContext, useContext } from "react";

export type TurnOnStep =
	| "checking"
	| "reading"
	| "sealing"
	| "verifying"
	| "finishing";

export interface Progress {
	step: TurnOnStep;
	done: number;
	total: number;
}

export type TurnResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "unsent_changes"
				| "offline"
				| "changed"
				| "figures_differ"
				| "no_recovery_key"
				| "app_update"
				/** Wrong, changed elsewhere, or not typed for this run. */
				| "password"
				/** A budget with someone else in it, whoever made it. */
				| "shared_budget"
				| "failed";
			detail?: string;
	  };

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
	/** A readable copy, made on the phone. */
	exportData(): Promise<{ uri: string }>;
	status(): {
		sync: "ok" | "syncing" | "offline" | "locked";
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
