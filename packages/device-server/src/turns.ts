/**
 * One thing at a time, and never waiting for itself. A handler on a phone waits
 * only for what is in memory, so everything it starts goes on before the next
 * timer fires. That makes waiting for oneself easy to see: work still in the
 * queue when a timer fires waits for work that waits for it.
 */
export class Stuck extends Error {
	override readonly name = "DeviceStuck";
}

/** Puts `work` in `queue`. If it is stuck there it never runs, and the caller hears at once. */
export function unlessStuck<T>(
	what: string,
	queue: (work: () => Promise<T>) => Promise<T>,
	work: () => Promise<T>,
): Promise<T> {
	return new Promise((resolve, reject) => {
		let state: "queued" | "started" | "dropped" = "queued";
		const stuck = () => new Stuck(`${what} waits for the one it is inside of`);
		queue(async () => {
			if (state === "dropped") throw stuck();
			state = "started";
			return work();
		}).then(resolve, reject);
		setTimeout(() => {
			if (state !== "queued") return;
			state = "dropped";
			reject(stuck());
		}, 0);
	});
}

/** A queue of runs. What a run throws is its caller's alone: the next one starts all the same. */
export function createTurns(): <T>(work: () => Promise<T>) => Promise<T> {
	let last: Promise<unknown> = Promise.resolve();
	return (work) =>
		unlessStuck(
			"A run",
			(turn) => {
				const mine = last.then(turn);
				last = mine.catch(() => undefined);
				return mine;
			},
			work,
		);
}

/** Gives up on work that has not ended after `ms`, so that whatever waits for it goes on. */
export async function within<T>(
	ms: number,
	work: () => Promise<T>,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Stuck(`A run did not end in ${ms} ms`)),
					ms,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
