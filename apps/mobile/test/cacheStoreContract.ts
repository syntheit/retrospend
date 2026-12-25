import {
	type CacheStore,
	LeaseLost,
} from "@retrospend/device-server/sync-next";

// What every CacheStore has to do about the turn of whoever writes. The app
// and a background task are two openers of one cache: one of them may sleep
// inside a write past its lease, while the other finishes a newer sync.

/** Runs the rules over the stores `make` gives: each call a new cache, and each `open` of it another opener. */
export function cacheStoreContract(
	name: string,
	make: () => { open: () => Promise<CacheStore> },
): void {
	describe(`a cache store: ${name}`, () => {
		const openers = async () => {
			const { open } = make();
			return [await open(), await open()] as const;
		};

		it("gives the rows under a prefix in order, and takes null as a delete", async () => {
			const [app, task] = await openers();
			await app.commit(
				[
					["row:b", "2"],
					["row:a", "1"],
					["shared", "3"],
				],
				1,
			);
			await task.commit([["row:b", null]], 1);
			expect(await app.entries("row:")).toEqual([["row:a", "1"]]);
			expect(await app.entries("")).toEqual([
				["row:a", "1"],
				["shared", "3"],
			]);
		});

		it("writes nothing of a turn that is over, and says that the lease is lost", async () => {
			const [app, task] = await openers();
			await app.commit([["row:a", "old"]], 9);
			await task.commit([["row:a", "new"]], 10);
			const late = app.commit(
				[
					["row:b", "old"],
					["row:a", null],
				],
				9,
			);
			await expect(late).rejects.toBeInstanceOf(LeaseLost);
			expect(await task.entries("")).toEqual([["row:a", "new"]]);
		});

		it("takes the same turn again, and a higher one", async () => {
			const [app] = await openers();
			for (const [turn, value] of [
				[3, "a"],
				[3, "b"],
				[12, "c"],
			] as const) {
				await app.commit([["row:a", value]], turn);
				expect(await app.entries("")).toEqual([["row:a", value]]);
			}
		});

		it("does not clear for an opener whose turn is over", async () => {
			const [app, task] = await openers();
			await app.commit([["row:a", "1"]], 1);
			await task.commit([["row:a", "2"]], 2);
			const all = (await app.entries("")).map(([key]): [string, null] => [
				key,
				null,
			]);
			await expect(app.commit(all, 1)).rejects.toBeInstanceOf(LeaseLost);
			expect(await app.entries("")).toEqual([["row:a", "2"]]);
			await task.commit(all, 2);
			expect(await app.entries("")).toEqual([]);
			await expect(app.commit([["row:a", "1"]], 1)).rejects.toBeInstanceOf(
				LeaseLost,
			);
		});

		it("remembers a turn that wrote no row, and starts at whatever turn comes first", async () => {
			const [app, task] = await openers();
			await task.commit([], 40);
			await expect(app.commit([["row:a", "1"]], 39)).rejects.toBeInstanceOf(
				LeaseLost,
			);
			expect(await app.entries("")).toEqual([]);
		});
	});
}
