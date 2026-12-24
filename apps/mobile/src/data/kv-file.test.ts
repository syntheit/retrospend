import { nodeDriver } from "../../test/nodeSqlite";
import { createKvFile, fill } from "./kv-file";
import { AccountGone, type KeyValueStore } from "./store";

// Ending a file: the last look at it and its end are one step.

const file = () => {
	const open = async () => {
		const db = nodeDriver();
		fill(db, [["a", "1"]]);
		return db;
	};
	return createKvFile(open, { log: () => undefined });
};

it("takes nothing after its end, although it could be opened again", async () => {
	const kv = file();
	expect(await kv.close()).toBe(true);
	await expect(kv.set("b", "2")).rejects.toThrow(AccountGone);
	await expect(kv.get("a")).rejects.toThrow(AccountGone);
});

it("a write asked for before the end is in what the last look sees; one asked for after it is refused", async () => {
	const kv = file();
	const seen: string[][] = [];
	const look = async (store: KeyValueStore) => {
		seen.push(await store.keys(""));
		return true;
	};
	const [before, ended, after] = await Promise.allSettled([
		kv.set("b", "2"),
		kv.close(look),
		kv.set("c", "3"),
	]);
	expect(before.status).toBe("fulfilled");
	expect(ended).toMatchObject({ value: true });
	expect(seen).toEqual([["a", "b"]]);
	expect(after).toMatchObject({ reason: expect.any(AccountGone) });
});

it("stays open when the last look says no", async () => {
	const kv = file();
	expect(await kv.close(async () => false)).toBe(false);
	await kv.set("b", "2");
	expect(await kv.keys("")).toEqual(["a", "b"]);
});
