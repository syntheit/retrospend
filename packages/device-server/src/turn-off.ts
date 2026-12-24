/**
 * The one way a protected account's own rows leave the phone: turning
 * protection off gives them back to the server (protection.stageRows). The
 * flow the person started holds a pass for as long as it runs and shows it
 * with each call; the router refuses the route without one, and every other
 * route with one.
 */
import type { RetrospendClient } from "@retrospend/api-client";

const STAGE_ROWS = "protection.stageRows";
/** The passes of the turn-offs that are running. */
const running = new WeakSet<object>();

type Stage = RetrospendClient["protection"]["stageRows"];
type Rows = Parameters<Stage>[0]["rows"];
type CallOptions = NonNullable<Parameters<Stage>[1]>;
/** Sends opened rows back. Works until the turn-off it was made for ends. */
export type SendBack = (rows: Rows, options?: CallOptions) => Promise<unknown>;

/** Runs a turn-off the person asked for; only `sendBack`, and only until `work` ends, may send rows. */
export async function whileTurningOff<T>(
	api: RetrospendClient,
	work: (sendBack: SendBack) => Promise<T>,
): Promise<T> {
	const pass = {};
	running.add(pass);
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

/** Whether a call gives rows back; `refused` unless it shows the pass of a turn-off that is running. */
export function givesRowsBack(
	route: string,
	turnOff: object | undefined,
): "yes" | "no" | "refused" {
	if (route !== STAGE_ROWS) return "no";
	return turnOff !== undefined && running.has(turnOff) ? "yes" : "refused";
}
