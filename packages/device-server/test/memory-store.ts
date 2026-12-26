/**
 * A protected store with nothing behind it: rows in memory, no vault, no disk.
 * It stands in for packages/device-sync in these tests.
 */
import type * as Bundle from "../src/bundle";
import type {
	Action,
	FullRow,
	HandlerCall,
	Outcome,
	PersonalStore,
} from "../src/types";

import { memoryNotes } from "./notes";

export function memoryStore(
	bundle: typeof Bundle,
	who: { userId: string; timeZone: string; now: string },
	rows: readonly FullRow[],
): PersonalStore & { asked: string[] } {
	const db = bundle.createDeviceDb();
	db.load(rows);
	const answered = new Map<string, Promise<Outcome>>();
	const listeners = new Set<() => void>();
	const asked: string[] = [];
	const run = (call: Pick<HandlerCall, "route" | "input" | "at" | "seed">) => {
		asked.push(call.route.join("."));
		return bundle.handlers.run(db, {
			route: call.route,
			input: call.input,
			at: call.at,
			seed: call.seed,
			userId: who.userId,
			timeZone: who.timeZone,
		});
	};
	return {
		asked,
		read: ({ route, input }) =>
			run({ route, input, at: who.now, seed: "a read makes nothing" }),
		unreadCategoryOf: async () => null,
		write(action: Action) {
			const before = answered.get(action.key);
			if (before) return before;
			const answer = run(action).then((outcome) => {
				if (outcome.ok) for (const tell of listeners) tell();
				return outcome;
			});
			answered.set(action.key, answer);
			return answer;
		},
		answerTo: async (key) => (await answered.get(key)) ?? null,
		sync: async () => ({ pulled: 0, sent: 0, issues: 0, status: "ok" }),
		notes: memoryNotes(),
		isPartial: async () => false,
		report: async () => undefined,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
