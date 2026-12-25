/** Waits for `work`, but no longer than `ms` and whatever becomes of it. */
export async function atMost(
	ms: number,
	work: Promise<unknown>,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const enough = new Promise<void>((done) => {
		timer = setTimeout(done, ms);
	});
	await Promise.race([work.catch(() => undefined), enough]);
	clearTimeout(timer);
}
