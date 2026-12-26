import { isBusyCode, isStaleCode } from "@retrospend/api-contract/errors";
import { useTranslations } from "use-intl";

/**
 * How a write failed, as far as its words differ. `busy`: the server took too
 * long, mostly behind someone else's change, and stored nothing; a dry run that
 * lost to another write is the same to the person. Not a word of the server's
 * reaches the screen: these name ours.
 */
export type Failure = "busy" | "error";
/** `false` while nothing failed, so it reads as the yes or no it mostly is. */
export type Failed = Failure | false;

export const failureOf = (error: unknown): Failure =>
	isBusyCode((error as { code?: unknown } | null)?.code) ? "busy" : "error";

/** The row was changed since the phone read it. */
export const isStale = (error: unknown): boolean =>
	isStaleCode((error as { code?: unknown } | null)?.code);

/** The app's server says there is no such row. */
export const isGone = (error: unknown): boolean =>
	(error as { code?: unknown } | null)?.code === "not_found";

/** The id of a new row is there already: an earlier try got through. */
export const isTaken = (error: unknown): boolean =>
	(error as { code?: unknown } | null)?.code === "id_taken";

/** For a write whose caller only says how it went, such as an undo. */
export const outcomeOf = (write: Promise<unknown>): Promise<Failed> =>
	write.then((): Failed => false, failureOf);

/** The one place a failure gets its words: `words` is what the screen says of any other one. */
export function useFailureText() {
	const t = useTranslations("errors");
	return (failed: Failed, words: string): string =>
		failed === "busy" ? t("busy") : words;
}
