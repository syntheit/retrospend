// The parts of the row records that live here (device-sync records.ts owns the
// payload): the id key, and the size an upload is planned with.
import { beforeAll, expect, it } from "vitest";
import {
	frozenValueIdKey,
	generateCollectionKey,
	KEY_BYTES,
	MAX_PLAINTEXT_BYTES,
	monthCloseIdKey,
	type Primitives,
	rowIdKey,
	sealedSize,
	sealRecord,
	toHex,
	VAULT_ENTITIES,
} from "../src";
import { createWebPrimitives } from "../src/web";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});

it("the row id key is its own, and needs a 32-byte account key", () => {
	const ak = p.randomBytes(KEY_BYTES);
	const keys = [rowIdKey, monthCloseIdKey, frozenValueIdKey].map((of) =>
		toHex(of(p, ak)),
	);
	expect(new Set(keys).size).toBe(3);
	expect(toHex(rowIdKey(p, ak))).toBe(keys[0]);
	expect(() => rowIdKey(p, ak.slice(1))).toThrow();
});

it("every entity has its own number and collection", () => {
	const all = Object.values(VAULT_ENTITIES);
	expect(new Set(all.map((e) => e.entity)).size).toBe(all.length);
	expect(new Set(all.map((e) => e.collectionId)).size).toBe(all.length);
});

it("sealedSize is the size sealRecord makes, at each side of a bucket and of the limit", () => {
	const key = generateCollectionKey(p);
	const place = {
		userId: "u",
		recordId: "r",
		version: 1,
		...VAULT_ENTITIES.row,
	};
	const note = (n: number) => ({ note: "x".repeat(n) });
	const seal = (n: number) => sealRecord(p, key, place, 1, note(n)).length;
	// 2 bytes of version and 11 of JSON around the text.
	for (const n of [0, 50, 51, 114, 115, MAX_PLAINTEXT_BYTES - 14])
		expect(sealedSize(note(n)), String(n)).toBe(seal(n));
	const over = MAX_PLAINTEXT_BYTES - 13;
	expect(sealedSize(note(over))).toBe(Number.POSITIVE_INFINITY);
	expect(() => seal(over)).toThrow();
});
