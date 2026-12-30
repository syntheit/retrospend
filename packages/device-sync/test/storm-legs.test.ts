/**
 * Random rounds of a leg and its entry apart: a few with fixed seeds here, as many
 * as asked for by hand, as in storm.test.ts:
 *
 *   STORM_ROUNDS=1000 STORM_FROM=1000 pnpm vitest run packages/device-sync/test/storm-legs.test.ts
 */
import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { legsRound } from "./suites/storm-legs";

const from = Number(process.env.STORM_FROM ?? 1);
const rounds = Number(process.env.STORM_ROUNDS ?? 60);

it("a leg and its entry are together, or the person is asked, and no balance they said is right moves without a question", async () => {
	const wrong: string[] = [];
	let asked = 0;
	for (let seed = from; seed < from + rounds; seed++) {
		const round = await legsRound(seed);
		if (round.wrong) wrong.push(`${seed}: ${round.wrong}`);
		asked += round.asked;
		if (process.env.STORM_LOG)
			appendFileSync(
				process.env.STORM_LOG,
				[
					`round ${seed}`,
					...round.log,
					...(round.wrong ? [`WRONG ${seed}: ${round.wrong}`] : []),
					"",
				].join("\n"),
			);
	}
	if (rounds > 60) console.log(`${rounds} rounds, ${wrong.length} wrong`);
	expect(wrong).toEqual([]);
	// Else nothing was ever apart, and the rounds say nothing.
	expect(asked).toBeGreaterThan(0);
}, 7_200_000);
