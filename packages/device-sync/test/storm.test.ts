/**
 * The storm rounds: a few with fixed seeds here, as many as asked for by hand:
 *
 *   STORM_ROUNDS=3000 STORM_FROM=1000 pnpm vitest run packages/device-sync/test/storm.test.ts
 *
 * STORM_LOG names a file that gets what happened in each round.
 */
import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { stormRound } from "./suites/storm";

const from = Number(process.env.STORM_FROM ?? 1);
const rounds = Number(process.env.STORM_ROUNDS ?? 60);

it("whatever happens, each write is stored once, pending or listed, no undone one returns, balances equal their legs and an honest server is not accused", async () => {
	const wrong: string[] = [];
	const seen = new Map<string, number[]>();
	let vouched = 0;
	for (let seed = from; seed < from + rounds; seed++) {
		const round = await stormRound(seed);
		vouched += round.vouched;
		if (round.wrong) wrong.push(`${seed}: ${round.wrong}`);
		if (process.env.STORM_LOG)
			appendFileSync(
				process.env.STORM_LOG,
				[
					`round ${seed}`,
					...round.log,
					JSON.stringify(round.refused),
					...(round.wrong ? [`WRONG ${seed}: ${round.wrong}`] : []),
					...round.limits.map((what) => `LIMIT ${seed}: ${what}`),
					...round.faults.map((what) => `FAULT ${seed}: ${what}`),
					"",
				].join("\n"),
			);
		for (const what of new Set([
			...round.accused.map((kind) => `accused: ${kind}`),
			...round.refused.map((why) => `refused: ${why}`),
			...round.limits.map((what) => `a known limit: ${what}`),
			...round.faults.map((what) => `a fault to be fixed: ${what}`),
			...(round.lost > 0 ? ["with a record lost for good"] : []),
			...(round.headless ? ["without a head at the end"] : []),
		]))
			seen.set(what, [...(seen.get(what) ?? []), seed]);
	}
	if (process.env.STORM_LOG)
		appendFileSync(
			process.env.STORM_LOG,
			`${rounds} rounds, ${wrong.length} wrong, ${vouched} receipts looked at\n`,
		);
	if (rounds > 60)
		console.log(
			`${rounds} rounds, ${wrong.length} wrong, ${vouched} receipts looked at`,
			[...seen].map(
				([what, seeds]) => `${seeds.length} ${what}: ${seeds.slice(0, 6)}`,
			),
		);
	expect(wrong).toEqual([]);
	expect([...seen.keys()].filter((what) => what.startsWith("accused"))).toEqual(
		[],
	);
}, 7_200_000);
