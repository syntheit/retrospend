import { getErrorLog } from "@/features/feedback/runtime";
import type { TurnResult } from "@/protection/lifecycle-context";
import type { Direction } from "./run";

/**
 * Keeps why a run stopped, for the feedback report and the phone's log. A
 * run that went through forgets the last stop. One the person ended, or a wrong
 * password, needs no report and leaves the stop before it where it is.
 */
export function noteEnd(
	flow: Direction,
	result: TurnResult,
	stopped: boolean,
): void {
	const log = getErrorLog();
	if (result.ok) {
		log.keepStop(null).catch(() => undefined);
		return;
	}
	const { reason, detail } = result;
	if (stopped || reason === "password") return;
	const names = detail?.split(" ") ?? [];
	const occurredAt = new Date().toISOString();
	log
		.keepStop({ flow, code: reason, names, occurredAt })
		.catch(() => undefined);
}
