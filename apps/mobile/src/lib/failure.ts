import type { ProblemCode } from "@retrospend/api-contract/errors";
import { useTranslations } from "use-intl";

/**
 * How a write failed, as far as its words differ. `busy`: the server took too
 * long, mostly behind someone else's change, and stored nothing. Not a word of
 * the server's reaches the screen: these name ours.
 */
export type Failure = "busy" | "error";
/** `false` while nothing failed, so it reads as the yes or no it mostly is. */
export type Failed = Failure | false;

const BUSY: ProblemCode = "busy";
export const failureOf = (error: unknown): Failure =>
	(error as { code?: unknown } | null)?.code === BUSY ? "busy" : "error";

/** The one place a failure gets its words: `words` is what the screen says of any other one. */
export function useFailureText() {
	const t = useTranslations("errors");
	return (failed: Failed, words: string): string =>
		failed === "busy" ? t("busy") : words;
}
