/**
 * The storm rounds: a few with fixed seeds here, as many as asked for by hand:
 *
 *   STORM_ROUNDS=3000 STORM_FROM=1000 pnpm vitest run packages/device-sync/test/storm.test.ts
 *
 * STORM_LOG names a file that gets what happened in each round. STORM_NONCE is
 * the share of all damage that takes the nonce of a record: 0 for none, 1 for all.
 */
import { appendFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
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
					...round.accused.map((kind) => `ACCUSED ${seed}: ${kind}`),
					...round.limits.map((what) => `LIMIT ${seed}: ${what}`),
					"",
				].join("\n"),
			);
		for (const what of new Set([
			...round.accused.map((kind) => `accused: ${kind}`),
			...round.refused.map((why) => `refused: ${why}`),
			...round.limits.map((what) => `a known limit: ${what}`),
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

it("a round made again from its number is the same round, whatever the clock of this machine says and however busy it is", async () => {
	const again = async (seed: number, now: string, isBusy: boolean) => {
		vi.useFakeTimers({ toFake: ["Date"], now: new Date(now) });
		const { setTimeout: real } = globalThis;
		const spy = vi.spyOn(globalThis, "setTimeout");
		let n = 0;
		if (isBusy)
			spy.mockImplementation(((work: () => void, ms?: number) =>
				real(() => {
					const until = performance.now() + (n++ % 40 === 0 ? 3 : 0);
					while (performance.now() < until);
					work();
				}, ms)) as typeof setTimeout);
		try {
			const { print, wrong, log } = await stormRound(seed);
			return { print, wrong, log };
		} finally {
			spy.mockRestore();
			vi.useRealTimers();
		}
	};
	for (const seed of [2, 5, 50957]) {
		const first = await again(seed, "2026-12-24T12:00:00Z", false);
		expect(await again(seed, "2027-03-01T02:59:59Z", true)).toEqual(first);
	}
}, 600_000);
