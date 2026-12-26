import { NotSent } from "@/features/write/useMoneyWrite";
import type { WealthAnswer } from "./deviceWealth";

/** The device refused a wealth write: nothing was sent, and the sheet's own error says so. */
export class WealthRefused extends NotSent {
	override readonly name = "WealthRefused";
}

/**
 * Ends a write the device refused by its own rules (a closed account, a bad
 * figure) as the failure the sheet already shows ("Couldn't save"), with no
 * request made: `useMoneyWrite` catches a throw and keeps the sheet open.
 * Every other answer passes through.
 */
export function throwIfRefused(
	answer: WealthAnswer,
): asserts answer is Exclude<WealthAnswer, { settled: "refused" }> {
	if (answer.settled === "refused") throw new WealthRefused(answer.reason);
}
