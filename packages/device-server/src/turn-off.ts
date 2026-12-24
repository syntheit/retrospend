/**
 * The one way an account's own rows leave the phone: turning protection off
 * gives them back to the server (protection.stageRows). The flow the person
 * started holds a pass for one account for as long as it runs, and shows it
 * with each call. The rule is asked twice: by the router, before a sealed field
 * is let through, and by the app's client as the last thing before any request
 * leaves (`refuseRowsBack` in apps/mobile/src/auth/account-api.ts), which also
 * covers an account the router is not used for and one nobody knows yet.
 */
import type { RetrospendClient } from "@retrospend/api-client";

const STAGE_ROWS = "protection.stageRows";
/** The passes of the turn-offs that are running, and the account each was made for. */
const running = new Map<object, string>();

/** A request was about to carry something only the phone may hold. A mistake in the app: nothing was sent. */
export class SealedFieldError extends Error {
	override readonly name = "SealedFieldError";
	constructor(route: string, fields: readonly string[]) {
		super(`${route} would send ${fields.join(", ")}`);
	}
}

type Stage = RetrospendClient["protection"]["stageRows"];
type Rows = Parameters<Stage>[0]["rows"];
type CallOptions = NonNullable<Parameters<Stage>[1]>;
/** Sends opened rows back. Works until the turn-off it was made for ends. */
export type SendBack = (rows: Rows, options?: CallOptions) => Promise<unknown>;

/**
 * Runs a turn-off the person asked for. `scope` is the account whose rows they
 * are, as the app writes it (`accountScope`). Only `sendBack`, only while that
 * account is signed in and only until `work` ends, may send rows.
 */
export async function whileTurningOff<T>(
	api: RetrospendClient,
	scope: string,
	work: (sendBack: SendBack) => Promise<T>,
): Promise<T> {
	const pass = {};
	running.set(pass, scope);
	try {
		return await work((rows, options) =>
			api.protection.stageRows(
				{ rows },
				{ ...options, context: { ...options?.context, turnOff: pass } },
			),
		);
	} finally {
		running.delete(pass);
	}
}

/** Whether a call gives rows back. Throws when it shows no pass of a turn-off that is running. */
export function givesRowsBack(route: string, turnOff?: object): boolean {
	if (route !== STAGE_ROWS) return false;
	// Whole rows: not all of them have a field the guard of requests knows by name.
	if (!turnOff || !running.has(turnOff))
		throw new SealedFieldError(route, ["rows"]);
	return true;
}

/** Throws for rows that are not of the account that is signed in now; `scope` is null while nobody is known. */
export function refuseRowsBack(
	path: readonly string[],
	scope: string | null,
	turnOff?: object,
): void {
	const route = path.join(".");
	if (!givesRowsBack(route, turnOff)) return;
	if (scope === null || running.get(turnOff as object) !== scope)
		throw new SealedFieldError(route, ["the rows of another account"]);
}
