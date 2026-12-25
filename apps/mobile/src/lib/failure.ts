import type { ProblemCode } from "@retrospend/api-contract/errors";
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

const BUSY: readonly ProblemCode[] = ["busy", "preview_busy"];
export const failureOf = (error: unknown): Failure =>
	BUSY.includes((error as { code?: unknown } | null)?.code as ProblemCode)
		? "busy"
		: "error";

/** For a write whose caller only says how it went, such as an undo. */
export const outcomeOf = (write: Promise<unknown>): Promise<Failed> =>
	write.then((): Failed => false, failureOf);

/** The one place a failure gets its words: `words` is what the screen says of any other one. */
export function useFailureText() {
	const t = useTranslations("errors");
	return (failed: Failed, words: string): string =>
		failed === "busy" ? t("busy") : words;
}
