import { isStaleCode } from "@retrospend/api-contract/errors";

const dataOf = (error: unknown) =>
	(error as { data?: { problem?: unknown } | null } | null)?.data;

/** Whether a save or a dry run was refused because its row changed since the form read it. Nothing was written. */
export const isStale = (error: unknown): boolean =>
	isStaleCode(dataOf(error)?.problem);

/** Whether nobody answered a call: what it sent may have been stored all the same. */
export const isUnanswered = (error: unknown): boolean =>
	error instanceof Error && !dataOf(error);
