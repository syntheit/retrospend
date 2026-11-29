import { createReadCache } from "@/data/cache";
import { createMemoryStore } from "@/data/store";
import { cachedEnvelopeEdits, envelopeEditsOn } from "./envelopeEditFlag";

// The server's word on envelope edits, kept for the next offline start.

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

describe("envelopeEditsOn", () => {
	it("is on only when the server says true", async () => {
		expect(
			await envelopeEditsOn(info({ envelopeEdits: true }) as never, cacheOf()),
		).toBe(true);
		expect(
			await envelopeEditsOn(info({ envelopeEdits: false }) as never, cacheOf()),
		).toBe(false);
	});

	it("is off for a server that leaves it out (before contract 1.20.0), whatever the other flags say", async () => {
		expect(
			await envelopeEditsOn(
				info({
					wealthWrites: true,
					categoryWrites: true,
					budgetMoves: true,
				}) as never,
				cacheOf(),
			),
		).toBe(false);
	});

	it("offline, reads what the server said last, and is off when it never said", async () => {
		const cache = cacheOf();
		expect(await envelopeEditsOn(down as never, cache)).toBe(false);
		expect(await cachedEnvelopeEdits(cache)).toBe(false);
		await envelopeEditsOn(info({ envelopeEdits: true }) as never, cache);
		expect(await envelopeEditsOn(down as never, cache)).toBe(true);
		expect(await cachedEnvelopeEdits(cache)).toBe(true);
		// A server that later says off turns it off, even if it said on before.
		await envelopeEditsOn(info({ envelopeEdits: false }) as never, cache);
		expect(await envelopeEditsOn(down as never, cache)).toBe(false);
	});
});
