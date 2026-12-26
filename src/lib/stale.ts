import { isStaleCode } from "@retrospend/api-contract/errors";

const problemOf = (error: unknown) =>
	(error as { data?: { problem?: unknown } | null } | null)?.data?.problem;

/** Whether a save or a dry run was refused because its row changed since the form read it. Nothing was written. */
export const isStale = (error: unknown): boolean =>
	isStaleCode(problemOf(error));

/** Whether a new row's id is there already: an earlier try of the same save got through. */
export const isIdTaken = (error: unknown): boolean =>
	problemOf(error) === "id_taken";
