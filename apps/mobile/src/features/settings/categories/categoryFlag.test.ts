import { createReadCache } from "@/data/cache";
import { createMemoryStore } from "@/data/store";
import { cachedCategoryWrites, categoryWritesOn } from "./categoryFlag";

// The server's word on category writes, kept for the next offline start.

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

describe("categoryWritesOn", () => {
	it("is on only when the server says true", async () => {
		expect(
			await categoryWritesOn(
				info({ categoryWrites: true }) as never,
				cacheOf(),
			),
		).toBe(true);
		expect(
			await categoryWritesOn(
				info({ categoryWrites: false }) as never,
				cacheOf(),
			),
		).toBe(false);
	});

	it("is off for a server that leaves it out (before contract 1.18.0), and the wealth flag does not turn it on", async () => {
		expect(
			await categoryWritesOn(info({ wealthWrites: true }) as never, cacheOf()),
		).toBe(false);
	});

	it("offline, reads what the server said last, and is off when it never said", async () => {
		const cache = cacheOf();
		expect(await categoryWritesOn(down as never, cache)).toBe(false);
		expect(await cachedCategoryWrites(cache)).toBe(false);
		await categoryWritesOn(info({ categoryWrites: true }) as never, cache);
		expect(await categoryWritesOn(down as never, cache)).toBe(true);
		expect(await cachedCategoryWrites(cache)).toBe(true);
		// A server that later says off turns it off, even if it said on before.
		await categoryWritesOn(info({ categoryWrites: false }) as never, cache);
		expect(await categoryWritesOn(down as never, cache)).toBe(false);
	});
});
