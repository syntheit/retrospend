// The one turn-on or turn-off under way. It lives outside the screens, so it
// goes on when a screen is left or the app is in the background, and a screen
// that comes back shows where it is.
import type {
	Progress,
	ProtectionLifecycle,
	TurnResult,
} from "@/protection/lifecycle-context";

export type Direction = "on" | "off";

export type Run =
	| { phase: "confirm"; direction: Direction }
	| {
			phase: "running";
			direction: Direction;
			progress: Progress | null;
			stopping: boolean;
	  }
	| {
			phase: "done";
			direction: Direction;
			result: TurnResult;
			/** The person asked to stop and it did not finish. */
			stopped: boolean;
	  };

export function createRunStore() {
	let run: Run | null = null;
	let abort: AbortController | null = null;
	const listeners = new Set<() => void>();
	function set(next: Run | null) {
		run = next;
		for (const tell of [...listeners]) tell();
	}

	return {
		get: () => run,
		subscribe(tell: () => void) {
			listeners.add(tell);
			return () => {
				listeners.delete(tell);
			};
		},
		/** Opens the screen that says what happens; a run under way stays. */
		show(direction: Direction) {
			if (run?.phase !== "running") set({ phase: "confirm", direction });
		},
		async start(lifecycle: ProtectionLifecycle, direction: Direction) {
			if (run?.phase === "running") return;
			const mine = new AbortController();
			abort = mine;
			set({ phase: "running", direction, progress: null, stopping: false });
			const onProgress = (progress: Progress) => {
				if (abort === mine && run?.phase === "running")
					set({ ...run, progress });
			};
			let result: TurnResult;
			try {
				result = await (direction === "on"
					? lifecycle.turnOn(onProgress, mine.signal)
					: lifecycle.turnOff(onProgress, mine.signal));
			} catch {
				result = { ok: false, reason: "failed" };
			}
			abort = null;
			set({
				phase: "done",
				direction,
				result,
				stopped: mine.signal.aborted && !result.ok,
			});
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
			if (run?.phase !== "running") set(null);
		},
	};
}

export const protectionRun = createRunStore();
