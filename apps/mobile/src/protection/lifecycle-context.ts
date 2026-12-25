// What the protection screens call (the frozen "Phone wiring interfaces"). The
// wiring layer implements it and provides it here; with none provided, no
// screen offers to turn protection on or off.
import type { PreviewResult } from "@retrospend/api-contract";
import type { Issue } from "@retrospend/device-server";
import { createContext, useContext } from "react";

export type TurnOnStep =
	| "checking"
	| "reading"
	| "sealing"
	| "verifying"
	| "finishing"
	/** Changes this phone had not sent, after protection was turned off elsewhere. */
	| "sending";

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
				/** The server does not hold all of the person's rows, so nothing was deleted on the phone. */
				| "server_incomplete"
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
	// Both optional until the wiring has them; nothing shows without both.
	/**
	 * Not null while the server says OFF and this phone still holds the account
	 * as protected; `unsent` counts the changes never sent, and may be 0.
	 * `subscribe` tells of changes.
	 */
	turnedOffElsewhere?(): { unsent: number } | null;
	/**
	 * Sends those changes, after the password step. `offline` stopped partway and
	 * calling again goes on; `changed` means the server says it is protected
	 * after all and nothing more was sent.
	 */
	sendOn?(
		onProgress: (p: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult>;
}

export const ProtectionLifecycleContext =
	createContext<ProtectionLifecycle | null>(null);

export const useLifecycle = (): ProtectionLifecycle | null =>
	useContext(ProtectionLifecycleContext);
