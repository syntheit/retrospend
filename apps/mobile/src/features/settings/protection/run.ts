// The one turn-on, turn-off or sending under way, and whose it is (and the
// question that leads to a sending, `choice`). It lives outside the
// screens, so it goes on when a screen is left or the app is in the
// background, and a screen that comes back shows where it is. It belongs to
// the signed-in account (`keepOnly`): another account, or none, aborts and
// forgets it, and a run for anyone else is refused.
import type {
	Progress,
	ProtectionLifecycle,
	TurnResult,
	WayOut,
} from "@/protection/lifecycle-context";
import type { Protection } from "@/protection/state";
import { noteEnd } from "./noteStop";

/**
 * `send`: turned off elsewhere, so this phone sends what it had not. `without`:
 * off, for an account that lost records, without those.
 */
export type Direction = "on" | "off" | "send" | "without";

/** What the person was shown when they confirmed: the preview's digest of a `without`, the way out of a `send`. */
export interface Seen {
	digest?: string;
	way?: WayOut | null;
}

/** Where the question shows: over the tabs, where it opens by itself, or on the protection page. */
export type ChoiceHost = "app" | "page";

export type Reason = Extract<TurnResult, { ok: false }>["reason"];

export type Run =
	| {
			phase: "confirm";
			direction: Direction;
			/** The last run was refused for its password. */
			refused?: true;
	  }
	| {
			phase: "running";
			direction: Direction;
			progress: Progress | null;
			stopping: boolean;
			/** A `send` that started with no change waiting. */
			empty?: true;
			/** A `send` that goes on in a new vault: protection stays on. */
			again?: true;
	  }
	| { phase: "done"; direction: Direction; ok: true; again?: true }
	| {
			phase: "done";
			direction: Direction;
			ok: false;
			reason: Reason;
			again?: true;
			/** The person asked to stop. */
			stopped: boolean;
			/** What stopped it can't be settled any more: it can go on without those records. */
			without?: true;
			/** With `rows_invalid`: the person's own rows that stopped it, as many as the server names at once. */
			rows?: { table: string; id: string }[];
			/** The run before this one was stopped by rows too: these are what was left. */
			more?: true;
			/** What the server said protection is, asked after the run ended; `send` does not ask. */
			protection: Protection;
	  };

/** A run whose end nobody knows; until a later answer, no screen says what protection is. */
export type Doubt = { direction: Direction };

export interface RunDeps {
	lifecycle: ProtectionLifecycle;
	/** Asks the server what protection is now; `unknown` without an answer. */
	readBack: () => Promise<Protection>;
}

/** What protection is once a run in this direction went through. */
export const targetOf = (direction: Direction): Protection =>
	direction === "on" ? "protected" : "unprotected";

/**
 * What may be said about protection after a run that did not finish. A lost
 * answer to the switch itself may still arrive at the server after it was
 * asked, so the state from before the switch proves nothing then.
 */
function sayable(
	direction: Direction,
	reason: Reason,
	switching: boolean,
	answer: Protection,
): Protection {
	const lost = switching && (reason === "failed" || reason === "offline");
	return lost && answer !== targetOf(direction) ? "unknown" : answer;
}

export function createRunStore() {
	/** The signed-in account, as `accountScope` writes it. */
	let owner: string | null = null;
	let run: Run | null = null;
	/** The run under way; a result for any other one lands nowhere. */
	let abort: AbortController | null = null;
	let doubt: Doubt | null = null;
	let choice: ChoiceHost | null = null;
	/** The last run that ended was stopped by rows. */
	let hadRows = false;
	/** The question has opened by itself for this account, in this start of the app. */
	let offered = false;
	const listeners = new Set<() => void>();
	function set(next: Run | null) {
		run = next;
		for (const tell of [...listeners]) tell();
	}

	/** The flow of a direction. */
	function start(
		{ lifecycle }: RunDeps,
		direction: Direction,
		{ digest = "", way }: Seen,
		onProgress: (progress: Progress) => void,
		signal: AbortSignal,
	): Promise<TurnResult> | undefined {
		if (direction === "on") return lifecycle.turnOn(onProgress, signal);
		if (direction === "off") return lifecycle.turnOff(onProgress, signal);
		if (direction === "without")
			return lifecycle.turnOffWithout?.(digest, onProgress, signal);
		const isTold = way === "accept" || way === "again";
		const how = isTold ? { without: true as const } : undefined;
		return lifecycle.sendOn?.(onProgress, signal, how);
	}

	async function begin(
		direction: Direction,
		deps: RunDeps,
		seen: Seen,
		empty?: true,
	) {
		const mine = new AbortController();
		abort = mine;
		const again = (direction === "send" && seen.way === "again") || undefined;
		let switching = false;
		set({
			phase: "running",
			direction,
			progress: null,
			stopping: false,
			empty,
			again,
		});
		const onProgress = (progress: Progress) => {
			if (progress.step === "finishing") switching = true;
			if (abort === mine && run?.phase === "running") set({ ...run, progress });
		};
		let result: TurnResult;
		try {
			result = (await start(
				deps,
				direction,
				seen,
				onProgress,
				mine.signal,
			)) ?? { ok: false, reason: "failed" };
		} catch (error) {
			const detail = (error as Error | null)?.name;
			result = { ok: false, reason: "failed", detail };
		}
		if (abort !== mine) return;
		const aborted = mine.signal.aborted;
		noteEnd(direction, result, aborted);
		const { rows } = result.ok ? {} : result;
		const more = rows && hadRows ? true : undefined;
		hadRows = rows !== undefined;
		if (result.ok) {
			abort = null;
			doubt = null;
			return set({ phase: "done", direction, ok: true, again });
		}
		const { reason } = result;
		const stopped = mine.signal.aborted;
		if (reason === "password" && !stopped) {
			abort = null;
			return set({ phase: "confirm", direction, refused: true });
		}
		// The server's word is what led here: it is not asked again, and nothing
		// is in doubt (the screens say what it reports, never what protection is).
		if (direction === "send") {
			abort = null;
			return set({
				phase: "done",
				direction,
				ok: false,
				again,
				reason,
				stopped,
				protection: "unknown",
			});
		}
		const answer = await deps.readBack().catch((): Protection => "unknown");
		if (abort !== mine) return;
		abort = null;
		const protection = sayable(direction, reason, switching, answer);
		// A server error on the last step reads as no answer. The server answering
		// right after shows the phone is connected, so it is not called offline.
		const isAnswering =
			switching && reason === "offline" && answer !== "unknown";
		const said = isAnswering ? "failed" : reason;
		if (isAnswering) noteEnd(direction, { ok: false, reason: said }, aborted);
		doubt = protection === "unknown" ? { direction } : null;
		set({
			phase: "done",
			direction,
			ok: false,
			reason: said,
			stopped,
			without: result.without,
			protection,
			rows,
			more,
		});
	}

	/** Aborts what is under way and forgets it, for a session that ends. */
	function drop() {
		abort?.abort();
		abort = null;
		doubt = null;
		choice = null;
		hadRows = false;
		set(null);
	}

	/**
	 * Opens the screen that says what happens and asks for the password: the one
	 * way to a first run, one left by an earlier start of the app and Try again.
	 * A run under way stays. False for an account that is not signed in.
	 */
	function show(scope: string | null, direction: Direction): boolean {
		if (scope === null || scope !== owner) return false;
		if (run?.phase !== "running") set({ phase: "confirm", direction });
		return true;
	}

	return {
		get: (scope: string | null) =>
			scope !== null && scope === owner ? run : null,
		subscribe(tell: () => void) {
			listeners.add(tell);
			return () => {
				listeners.delete(tell);
			};
		},
		getDoubt: (scope: string | null) =>
			scope !== null && scope === owner ? doubt : null,
		/** The server has said what protection is, asked after the run ended. */
		settle() {
			doubt = null;
			set(run);
		},
		/** Says who is signed in (null for nobody), and drops anyone else's run. */
		keepOnly(scope: string | null) {
			if (scope === owner) return;
			owner = scope;
			offered = false;
			drop();
		},
		drop,
		show,
		getChoice: (scope: string | null) =>
			scope !== null && scope === owner ? choice : null,
		/** Opens the question by itself, once; the caller sees that nothing is in the way. */
		offer(scope: string | null) {
			if (scope === null || scope !== owner || offered) return;
			offered = true;
			choice = "app";
			set(run);
		},
		/** Opens it because the person asked. */
		choose(scope: string | null, host: ChoiceHost) {
			if (scope === null || scope !== owner || run?.phase === "running") return;
			offered = true;
			choice = host;
			// A step or an end that never showed does not stay in the way.
			run = null;
			set(run);
		},
		closeChoice() {
			if (choice === null) return;
			choice = null;
			set(run);
		},
		/**
		 * The confirm of the screen `seen` came from, and the only start there is.
		 * Every run waits for the password typed for it; a screen closed or
		 * replaced meanwhile starts nothing.
		 */
		async confirm(
			seen: Run,
			deps: RunDeps,
			checkPassword: () => Promise<boolean>,
			told: Seen = {},
		) {
			if (seen.phase !== "confirm" || run !== seen) return;
			if (!(await checkPassword())) return;
			if (run !== seen) return;
			// Sending answers one thing only: that it still is turned off elsewhere.
			const waiting =
				seen.direction === "send"
					? deps.lifecycle.turnedOffElsewhere?.()
					: undefined;
			if (seen.direction === "send" && !waiting) return set(null);
			const empty = waiting?.unsent === 0 || undefined;
			await begin(seen.direction, deps, told, empty);
		},
		/** Not once it is switching: that step is one commit. */
		stop() {
			if (run?.phase !== "running" || run.progress?.step === "finishing")
				return;
			abort?.abort();
			set({ ...run, stopping: true });
		},
		/** A run under way cannot be closed away. */
		close() {
			if (run && run.phase !== "running") set(null);
		},
		/** The screen is gone: a confirm goes with it, a run and its end stay. */
		leave() {
			if (run?.phase === "confirm") set(null);
		},
	};
}

export const protectionRun = createRunStore();
