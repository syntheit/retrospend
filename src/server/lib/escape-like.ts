/**
 * Text for an ILIKE that must match it as written. Prisma compiles `equals` with
 * `mode: "insensitive"` to ILIKE and does not escape the value, so `%`, `_` and
 * a backslash in it would match other rows.
 */
export const escapeLike = (text: string): string =>
	text.replace(/[\\%_]/g, "\\$&");
