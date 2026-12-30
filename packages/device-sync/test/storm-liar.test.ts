/**
 * The rounds of a server that lies: a few here, as many as asked for by hand.
 *
 *   LIAR_ROUNDS=2000 LIAR_FROM=1000 pnpm vitest run packages/device-sync/test/storm-liar.test.ts
 *
 * LIAR_ONLY tells one of its lies alone (suites/storm-liar.ts), LIAR_LOG names a
 * file that gets what happened in the rounds that went wrong, or in all of them
 * with LIAR_ALL=1.
 */
import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LIES, type Lie, liarRound } from "./suites/storm-liar";

const from = Number(process.env.LIAR_FROM ?? 1);
const rounds = Number(process.env.LIAR_ROUNDS ?? 40);
const only = LIES.find((lie) => lie === process.env.LIAR_ONLY) as
	| Lie
	| undefined;

it("a server that lies is found out, or what it hides is listed", async () => {
	const wrong: string[] = [];
	const sum = { underMark: 0, receipts: 0, doubts: 0 };
	for (let seed = from; seed < from + rounds; seed++) {
		const round = await liarRound(seed, only);
		sum.underMark += round.underMark;
		sum.receipts += round.receipts;
		sum.doubts += round.doubts;
		if (round.wrong) wrong.push(`${seed}: ${round.wrong}`);
		if (process.env.LIAR_LOG && (round.wrong || process.env.LIAR_ALL))
			appendFileSync(
				process.env.LIAR_LOG,
				`round ${seed}\n${round.log.join("\n")}\nWRONG ${seed}: ${round.wrong}\n`,
			);
	}
	if (rounds > 40)
		console.log(
			`${rounds} rounds, ${wrong.length} wrong${only ? `, ${only}` : ""}`,
			sum,
		);
	expect(wrong).toEqual([]);
	// They do get into doubt, and they do vouch.
	expect(sum.doubts).toBeGreaterThan(0);
	expect(sum.receipts).toBeGreaterThan(0);
}, 7_200_000);
