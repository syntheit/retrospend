/**
 * A counting gate: at most `max` calls to `run` are in flight, the rest wait
 * in order. A finishing call hands its slot straight to the next waiter, so
 * the count never overshoots between the release and the resume. With
 * `patience`, a call that waited `ms` leaves the line with that error.
 */
export function createLimiter(
	max: number,
	patience?: { readonly ms: number; readonly error: () => Error },
) {
	let active = 0;
	const waiting: Array<() => void> = [];

	return async function run<T>(work: () => Promise<T>): Promise<T> {
		if (active < max) active++;
		else
			await new Promise<void>((resolve, reject) => {
				const go = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer =
					patience &&
					setTimeout(() => {
						waiting.splice(waiting.indexOf(go), 1);
						reject(patience.error());
					}, patience.ms);
				waiting.push(go);
			});
		try {
			return await work();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else active--;
		}
	};
}
