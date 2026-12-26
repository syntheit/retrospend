import { contract, listContractRoutes } from "@retrospend/api-contract";
import {
	BUDGET_REASONS,
	PROBLEM_CODES,
	PROTECTION_SWITCH_REASONS,
} from "@retrospend/api-contract/errors";
import { RECORD_MODELS } from "@retrospend/api-contract/protection-inventory";
import {
	KEEPS_ON,
	NO_ANSWER,
	STOP_REASONS,
	STOP_WORDS,
} from "@retrospend/device-account/turn";
import { AccountGone, StoreNotReady, ValueDamaged } from "@/data/store";
import { getErrorLog } from "@/features/feedback/runtime";
import type { TurnResult } from "@/protection/lifecycle-context";
import type { Direction } from "./run";

/** What is said for anything our own code has no name for, a server's text for one. */
const OTHER = "other";

/** The classes an exception on the phone can be of. */
const ERRORS: readonly Error[] = [
	new Error(),
	new TypeError(),
	new RangeError(),
	new ReferenceError(),
	new SyntaxError(),
	new AccountGone(),
	new StoreNotReady(),
	new ValueDamaged(null),
];

let routes: ReadonlySet<string> | null = null;
/** The contract's own table, read at the first stop. */
function isRoute(name: string): boolean {
	routes ??= new Set(
		listContractRoutes(contract).map(({ key }) => key.join(".")),
	);
	return routes.has(name);
}
const NAMES: ReadonlySet<string> = new Set([
	...RECORD_MODELS,
	...PROBLEM_CODES,
	...BUDGET_REASONS,
	...PROTECTION_SWITCH_REASONS,
	...STOP_REASONS,
	...STOP_WORDS,
	...Object.keys(KEEPS_ON),
	...NO_ANSWER,
	...ERRORS.map(({ name }) => name),
]);
/** Whether our own code has this name for a place or a cause. */
export const isKnownStop = (name: string): boolean =>
	NAMES.has(name) || isRoute(name);

/**
 * `detail` as names: one of ours, or the routes that differ. It may be of a
 * server's making, whatever its type says, and then it is no name.
 */
function namesOf(detail: unknown): string[] {
	if (detail === undefined || detail === "") return [];
	if (typeof detail !== "string") return [OTHER];
	if (isKnownStop(detail)) return [detail];
	const parts = detail.split(" ");
	return parts.every(isRoute) ? parts : [OTHER];
}

/**
 * Keeps why a run stopped, for the feedback report and the phone's log. A
 * run that went through forgets the last stop. One the person ended, or a wrong
 * password, needs no report and leaves the stop before it where it is. The run
 * goes on whatever becomes of the note.
 */
export function noteEnd(
	flow: Direction,
	result: TurnResult,
	stopped: boolean,
): void {
	try {
		const { ok } = result;
		if (!ok && (stopped || result.reason === "password")) return;
		const stop = ok
			? null
			: {
					flow,
					code: isKnownStop(result.reason) ? result.reason : OTHER,
					names: namesOf(result.detail),
					occurredAt: new Date().toISOString(),
				};
		getErrorLog()
			.keepStop(stop)
			.catch(() => undefined);
	} catch (e) {
		const error = e as Error | null;
		console.warn("The stop was not kept", error?.name);
	}
}
