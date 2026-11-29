import type { WealthAnswer } from "./deviceWealth";

/** The device refused a wealth write: nothing was sent, and the sheet's own error says so. */
export class WealthRefused extends Error {
	override readonly name = "WealthRefused";
}

/**
 * Ends a write the device refused by its own rules (a closed account, a taken
 * id) as the failure the sheet already shows ("Couldn't save"), with no request
 * made: `useMoneyWrite` catches a throw and keeps the sheet open. A taken id
 * first gets `renewId` called, so the next press writes under a new one. Every
 * other answer passes through.
 */
export function throwIfRefused(
	answer: WealthAnswer,
	renewId?: () => void,
): asserts answer is Exclude<WealthAnswer, { settled: "refused" }> {
	if (answer.settled !== "refused") return;
	if (answer.reason === "id_taken") renewId?.();
	throw new WealthRefused(answer.reason);
}
