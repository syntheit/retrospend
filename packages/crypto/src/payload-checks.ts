// The checks every sealed payload reader shares (frozen-values.ts, the engine's
// month-close-records.ts): a date or an instant that is real, not just shaped
// like one. The one owner; a payload reader never writes its own.

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A calendar date `YYYY-MM-DD` that exists (2026-02-31 is not one). */
export const isIsoDate = (text: unknown): text is string => {
	if (typeof text !== "string" || !DATE.test(text)) return false;
	const at = new Date(`${text}T00:00:00Z`);
	// 2026-02-31 reads as March 3: only a date that prints as itself is one.
	return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text);
};

/** An instant in the one form `Date.toISOString` prints, which is how every writer makes one. */
export const isIsoInstant = (text: unknown): text is string => {
	if (typeof text !== "string") return false;
	const at = new Date(text);
	return !Number.isNaN(at.getTime()) && at.toISOString() === text;
};
