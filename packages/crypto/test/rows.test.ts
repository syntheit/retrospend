// The parts of the row records that live here (device-sync records.ts owns the
// payload): the id key, and the size an upload is planned with.
import { beforeAll, expect, it } from "vitest";
import {
	addSums,
	EMPTY_SUM,
	frozenValueIdKey,
	generateCollectionKey,
	KEY_BYTES,
	MAX_PLAINTEXT_BYTES,
	monthCloseIdKey,
	type Primitives,
	recordTerm,
	rowIdKey,
	sealedSize,
	sealRecord,
	setSumKey,
	subtractSums,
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
	const keys = [rowIdKey, setSumKey, monthCloseIdKey, frozenValueIdKey].map(
		(of) => toHex(of(p, ak)),
	);
	expect(new Set(keys).size).toBe(4);
	expect(toHex(rowIdKey(p, ak))).toBe(keys[0]);
	expect(() => rowIdKey(p, ak.slice(1))).toThrow();
	expect(() => setSumKey(p, ak.slice(1))).toThrow();
});

it("the vault's sum does not depend on order, and an upload changes it by its own records alone", () => {
	const key = setSumKey(p, p.randomBytes(KEY_BYTES));
	const term = (id: string, version: number) => recordTerm(p, key, id, version);
	const sum = (...terms: Uint8Array[]) => terms.reduce(addSums, EMPTY_SUM);
	const whole = sum(term("a", 1), term("b", 2), term("c", 3));
	expect(whole).toEqual(sum(term("c", 3), term("a", 1), term("b", 2)));
	expect(addSums(subtractSums(whole, term("b", 2)), term("b", 3))).toEqual(
		sum(term("a", 1), term("b", 3), term("c", 3)),
	);
	expect(subtractSums(EMPTY_SUM, term("a", 1))).toEqual(
		subtractSums(whole, addSums(whole, term("a", 1))),
	);
	// Left out, older, or under another id or key: another sum.
	for (const other of [
		sum(term("a", 1), term("b", 2)),
		sum(term("a", 1), term("b", 1), term("c", 3)),
		sum(term("a", 1), term("b", 3), term("c", 2)),
	])
		expect(other).not.toEqual(whole);
	expect(recordTerm(p, p.randomBytes(KEY_BYTES), "a", 1)).not.toEqual(
		term("a", 1),
	);
	// Carries and borrows run through all 32 bytes.
	const one = Uint8Array.from({ length: 32 }, (_, i) => (i === 0 ? 1 : 0));
	const most = new Uint8Array(32).fill(255);
	expect(addSums(most, one)).toEqual(EMPTY_SUM);
	expect(subtractSums(EMPTY_SUM, one)).toEqual(most);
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
