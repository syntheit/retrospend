import { createMemoryStore, ValueDamaged } from "@/data/store";
import {
	clearStaleServerOnFirstRun,
	clearStaleSession,
	startFresh,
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

	it("finishes a sign-out: the session and the cache go, the unsent changes stay", async () => {
		const store = createMemoryStore();
		await store.set("app:first-run", "signing-out");
		for (const key of ["cache:a", "ui.b", "outbox:c"])
			await store.set(key, "1");
		const clear = jest.fn(async () => {});
		expect(await clearStaleSession(store, clear)).toBe(true);
		expect(clear).toHaveBeenCalledTimes(1);
		expect(await store.keys("")).toEqual(["app:first-run", "outbox:c"]);
		expect(await clearStaleSession(store, clear)).toBe(false);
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
	await startFresh(store);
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
		await startFresh(store);
		let cleared = 0;
		const clear = async () => {
			cleared++;
		};
		expect(await clearStaleServerOnFirstRun(store, clear)).toBe(false);
		expect(cleared).toBe(0);
	});
});
