import { env } from "~/env";
import { errorCode } from "~/server/error-code";
import { dropExpiredOfAll } from "./export-drop";

/**
 * The hourly sweep that makes "files live 24 hours" true for every user, not
 * only those who export again. It runs on the owner connection (no RLS) over
 * all users' expired export_job rows, dropping each with its file
 * (export-drop.ts).
 */

const BATCH = 200;
const EVERY_MS = 60 * 60 * 1000;

export async function sweepExpiredExports(now = new Date()): Promise<number> {
	let removed = 0;
	for (;;) {
		const dropped = await dropExpiredOfAll(now, BATCH);
		if (dropped === 0) return removed;
		removed += dropped;
	}
}

const started = Symbol.for("retrospend.exportSweep");

/** Starts the hourly sweep once per server process. */
export function startExportSweep(everyMs = EVERY_MS) {
	if (env.NODE_ENV === "test") return;
	const g = globalThis as Record<symbol, unknown>;
	if (g[started]) return;
	const timer = setInterval(() => {
		sweepExpiredExports().catch((error) => {
			console.error("Export sweep failed:", errorCode(error));
		});
	}, everyMs);
	// A pending sweep must not keep the process alive.
	timer.unref();
	g[started] = true;
}
