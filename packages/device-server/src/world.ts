/**
 * What the server's code sees of the outside while it runs on a phone: the
 * clock stands at the action's time, and every random byte comes from the
 * action's seed, so running the action again gives the same rows. The build
 * puts these in place of `Date`, `performance`, `crypto` and `Math.random` in every module of
 * the bundle (aliases.ts, GLOBALS). The app around it keeps its own.
 */
import { sha256Bytes } from "@retrospend/domain/sha256";

const RealDate = globalThis.Date;

let run: { at: number; seed: string; block: number; left: number[] } | null =
	null;

/** Runs `work` with the clock at `at` and randomness from `seed`. One at a time: the caller queues. */
export async function inWorld<T>(
	at: string,
	seed: string,
	work: () => Promise<T>,
): Promise<T> {
	const time = RealDate.parse(at);
	if (Number.isNaN(time)) throw new Error("A run needs a time");
	if (!seed) throw new Error("A run needs a seed");
	if (run) throw new Error("Two runs at once");
	run = { at: time, seed, block: 0, left: [] };
	try {
		return await work();
	} finally {
		run = null;
	}
}

/** `n` bytes of the seed's stream: SHA-256 of the seed and a counter, block after block. */
export function drawBytes(n: number): Uint8Array {
	if (!run) throw new Error("Randomness outside a run");
	while (run.left.length < n)
		run.left.push(...sha256Bytes(`${run.seed}:${run.block++}`));
	return Uint8Array.from(run.left.splice(0, n));
}

const now = () => run?.at ?? RealDate.now();

/** Real dates, made by the real constructor: only "now" is the run's. */
function PinnedDate(...args: unknown[]) {
	return Reflect.construct(RealDate, args.length ? args : [now()]);
}
PinnedDate.prototype = RealDate.prototype;
PinnedDate.now = now;
PinnedDate.parse = RealDate.parse;
PinnedDate.UTC = RealDate.UTC;

export { PinnedDate as Date };

/**
 * The clock db-tx.ts measures a transaction by. It stands too: a run has a
 * limit of its own (run.ts), and none of its transactions runs out of time.
 */
export const performance = { now };

function randomUUID(): string {
	const b = drawBytes(16);
	b[6] = ((b[6] as number) & 0x0f) | 0x40;
	b[8] = ((b[8] as number) & 0x3f) | 0x80;
	const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		hex.slice(12, 16),
		hex.slice(16, 20),
		hex.slice(20),
	].join("-");
}

export const crypto = {
	randomUUID,
	getRandomValues<T extends Uint8Array>(into: T): T {
		into.set(drawBytes(into.length));
		return into;
	},
};

export function random(): number {
	return new DataView(drawBytes(4).buffer).getUint32(0) / 2 ** 32;
}
