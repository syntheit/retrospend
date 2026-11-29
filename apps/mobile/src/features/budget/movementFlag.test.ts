import { createReadCache } from "@/data/cache";
import { createMemoryStore } from "@/data/store";
import { budgetMovesOn, cachedBudgetMoves } from "./movementFlag";

// The server's word on budget movements, kept for the next offline start.

const info = (features: Record<string, boolean>) => ({
	platform: { serverInfo: jest.fn(async () => ({ features })) },
});
const down = {
	platform: {
		serverInfo: jest.fn(async () => {
			throw new Error("Network request failed");
		}),
	},
};
const cacheOf = () => createReadCache(createMemoryStore(), "scope");

describe("budgetMovesOn", () => {
	it("is on only when the server says true", async () => {
		expect(
			await budgetMovesOn(info({ budgetMoves: true }) as never, cacheOf()),
		).toBe(true);
		expect(
			await budgetMovesOn(info({ budgetMoves: false }) as never, cacheOf()),
		).toBe(false);
	});

	it("is off for a server that leaves it out (before contract 1.19.0), whatever the other flags say", async () => {
		expect(
			await budgetMovesOn(
				info({ wealthWrites: true, categoryWrites: true }) as never,
				cacheOf(),
			),
		).toBe(false);
	});

	it("offline, reads what the server said last, and is off when it never said", async () => {
		const cache = cacheOf();
		expect(await budgetMovesOn(down as never, cache)).toBe(false);
		expect(await cachedBudgetMoves(cache)).toBe(false);
		await budgetMovesOn(info({ budgetMoves: true }) as never, cache);
		expect(await budgetMovesOn(down as never, cache)).toBe(true);
		expect(await cachedBudgetMoves(cache)).toBe(true);
		// A server that later says off turns it off, even if it said on before.
		await budgetMovesOn(info({ budgetMoves: false }) as never, cache);
		expect(await budgetMovesOn(down as never, cache)).toBe(false);
	});
});
