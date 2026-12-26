import { isBusyCode } from "@retrospend/api-contract/errors";
import { useTranslations } from "use-intl";

/**
 * How a write failed, as far as its words differ. `busy`: the server took too
 * long, mostly behind someone else's change, and stored nothing; a dry run that
 * lost to another write is the same to the person. Not a word of the server's
 * reaches the screen: these name ours. `unread`: this phone cannot read a
 * record the write needs, and says so until the person settles that.
 */
export type Failure = "busy" | "unread" | "error";
/** `false` while nothing failed, so it reads as the yes or no it mostly is. */
export type Failed = Failure | false;

export function failureOf(error: unknown): Failure {
	const code = (error as { code?: unknown } | null)?.code;
	if (code === "record_unreadable") return "unread";
	return isBusyCode(code) ? "busy" : "error";
}

/** The failure a wider word names, when it is one with words of its own; false for any other. */
export const saidOf = (word: string): Exclude<Failed, "error"> =>
	word === "busy" || word === "unread" ? word : false;

/** For a write whose caller only says how it went, such as an undo. */
export const outcomeOf = (write: Promise<unknown>): Promise<Failed> =>
	write.then((): Failed => false, failureOf);

/** The one place a failure gets its words: `words` is what the screen says of any other one. */
export function useFailureText() {
	const t = useTranslations("errors");
	return (failed: Failed, words: string): string =>
		failed === "busy" || failed === "unread" ? t(failed) : words;
}
