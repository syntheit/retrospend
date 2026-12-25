/**
 * What is safe to log about an error: its code or its cause's, or its name,
 * never its message. A message can carry what a person wrote: Prisma's prints
 * the values of a query, JSON.parse a piece of the text it could not read, an
 * import error a cell of the file.
 */
export function errorCode(error: unknown): string {
	for (const e of [error, (error as { cause?: unknown } | null)?.cause]) {
		const code = (e as { code?: unknown } | null | undefined)?.code;
		if (typeof code === "string") return code;
	}
	return error instanceof Error ? error.name : "unknown";
}
