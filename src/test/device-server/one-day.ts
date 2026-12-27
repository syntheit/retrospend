import { dayKey } from "@retrospend/domain/time-zone";

/**
 * Runs a comparison of figures read at two moments. Some figures count whole
 * days (accounts.runway), so when the day in `zone` changed while it ran,
 * passed or not, it is run once more, both sides read anew.
 */
export async function onOneDay<T>(
	zone: string,
	run: () => Promise<T>,
): Promise<T> {
	const day = () => dayKey(new Date(), zone);
	const began = day();
	try {
		const value = await run();
		if (day() === began) return value;
	} catch (error) {
		if (day() === began) throw error;
	}
	return run();
}
