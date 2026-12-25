import type { ProblemCode } from "@retrospend/api-contract/errors";

const BUSY: ProblemCode = "busy";

/**
 * Whether the server took too long for this call, mostly behind someone else's
 * change: it stored nothing, and the same call can be made again. Also told of
 * an error of ours that names it as its cause.
 */
export function isBusy(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { data, cause } = error as {
		data?: { problem?: unknown } | null;
		cause?: unknown;
	};
	return data?.problem === BUSY || isBusy(cause);
}

/** What a sheet says of a failed save: ours for a busy server, else its line with the server's message muted under it (GUIDELINE §12). */
export function failureWords(
	error: unknown,
	words: { failed: string; busy: string },
): { text: string; detail?: string } {
	if (isBusy(error)) return { text: words.busy };
	return error instanceof Error && error.message
		? { text: words.failed, detail: error.message }
		: { text: words.failed };
}
