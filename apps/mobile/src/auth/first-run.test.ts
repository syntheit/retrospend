import { createMemoryStore, ValueDamaged } from "@/data/store";
import {
	clearStaleServerOnFirstRun,
	clearStaleTokenOnFirstRun,
} from "./first-run";

describe("clearStaleTokenOnFirstRun", () => {
	it("drops a token that outlived a reinstall, once", async () => {
		const store = createMemoryStore();
		let cleared = 0;
		const tokens = {
			clear: async () => {
				cleared++;
			},
		};
		expect(await clearStaleTokenOnFirstRun(store, tokens)).toBe(true);
		expect(cleared).toBe(1);
		expect(await clearStaleTokenOnFirstRun(store, tokens)).toBe(false);
		expect(cleared).toBe(1);
	});
});

it("a marker that is there but cannot be read is not a first run: nobody is signed out", async () => {
	const store = {
		...createMemoryStore(),
		get: async () => {
			throw new ValueDamaged("app:first-run");
		},
	};
	const clear = jest.fn(async () => {});
	expect(await clearStaleTokenOnFirstRun(store, { clear })).toBe(false);
	expect(await clearStaleServerOnFirstRun(store, clear)).toBe(false);
	expect(clear).not.toHaveBeenCalled();
});

describe("clearStaleServerOnFirstRun", () => {
	it("forgets a server that outlived a reinstall", async () => {
		const store = createMemoryStore();
		let cleared = 0;
		const clear = async () => {
			cleared++;
		};
		expect(await clearStaleServerOnFirstRun(store, clear)).toBe(true);
		expect(cleared).toBe(1);
	});

	it("keeps the server once the first run is marked", async () => {
		const store = createMemoryStore();
		await clearStaleTokenOnFirstRun(store, { clear: async () => {} });
		let cleared = 0;
		const clear = async () => {
			cleared++;
		};
		expect(await clearStaleServerOnFirstRun(store, clear)).toBe(false);
		expect(cleared).toBe(0);
	});
});
