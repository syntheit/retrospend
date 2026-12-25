import { createMemoryStore, ValueDamaged } from "@/data/store";
import {
	clearStaleServerOnFirstRun,
	clearStaleSession,
	markRun,
} from "./first-run";

describe("clearStaleSession", () => {
	it("drops a token that outlived a reinstall, once", async () => {
		const store = createMemoryStore();
		let cleared = 0;
		const clear = async () => {
			cleared++;
		};
		expect(await clearStaleSession(store, clear)).toBe(true);
		expect(cleared).toBe(1);
		expect(await clearStaleSession(store, clear)).toBe(false);
		expect(cleared).toBe(1);
	});

	it("tries again at the next start while the token is still there", async () => {
		const store = createMemoryStore();
		const stuck = async () => {
			throw new Error("keystore");
		};
		await expect(clearStaleSession(store, stuck)).rejects.toThrow("keystore");
		expect(await clearStaleSession(store, async () => {})).toBe(true);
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
	expect(await clearStaleSession(store, clear)).toBe(false);
	// Nor is it written over, which would stop every sign-in.
	const set = jest.spyOn(store, "set");
	await markRun(store);
	expect(set).not.toHaveBeenCalled();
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
		await markRun(store);
		let cleared = 0;
		const clear = async () => {
			cleared++;
		};
		expect(await clearStaleServerOnFirstRun(store, clear)).toBe(false);
		expect(cleared).toBe(0);
	});
});
