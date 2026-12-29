/**
 * Random ends of a protection period: a few with fixed seeds here, as many as
 * asked for by hand, as in storm.test.ts:
 *
 *   STORM_ROUNDS=1000 STORM_FROM=1000 pnpm vitest run packages/device-sync/test/storm-ends.test.ts
 */
import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { endsRound } from "./suites/storm-ends";

const from = Number(process.env.STORM_FROM ?? 1);
const rounds = Number(process.env.STORM_ROUNDS ?? 60);

it("whatever a phone held when a period ended is on the server's side, listed or still held", async () => {
	const wrong: string[] = [];
	const reached = new Map<string, number>();
	for (let seed = from; seed < from + rounds; seed++) {
		const round = await endsRound(seed);
		if (round.wrong) wrong.push(`${seed}: ${round.wrong}`);
		for (const [what, n] of round.reached)
			reached.set(what, (reached.get(what) ?? 0) + n);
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
	if (rounds > 60)
		console.log(`${rounds} rounds, ${wrong.length} wrong`, [...reached]);
	expect(wrong).toEqual([]);
	// Each way out was taken, or these rounds say nothing of it.
	expect([...reached.keys()].sort()).toEqual([
		"half a first pull",
		"out by a whole receipt",
		"out by without",
		"out by without+word",
		"over to the new vault",
	]);
}, 7_200_000);
