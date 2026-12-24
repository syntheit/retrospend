/** One step at a time, in the order asked: a wipe never lands in the middle of a write. */
export function serial() {
	let tail: Promise<unknown> = Promise.resolve();
	return <T>(step: () => Promise<T>): Promise<T> => {
		const run = tail.then(step, step);
		tail = run.catch(() => undefined);
		return run;
	};
}
