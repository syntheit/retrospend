// The receipt of an ended protection period. The pinned tags come from
// Python's hashlib (blake2b, digest_size=32, keyed) over the bytes the header
// of receipt.ts names, not from this library.
import { beforeAll, expect, it } from "vitest";
import {
	derivedId,
	fromBase64Url,
	PERIOD_BYTES,
	type Primitives,
	type ReceiptPurpose,
	receiptTag,
} from "../src";
import { createWebPrimitives } from "../src/web";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});
const period = Uint8Array.from({ length: PERIOD_BYTES }, (_, i) => i);

it("is the pinned tag of the period, the user and the head version", () => {
	expect(receiptTag(p, period, "user_1", 7)).toBe(
		"jhVJTRRP_bSipYwj2nt7EXr6ZnTE2Q82OsL38B6l1ww",
	);
	expect(receiptTag(p, period, "user_1", 8)).toBe(
		"u2AGh5yYCUol4psCtyuv6Zv6GioctadPt6iGPo5mhRU",
	);
	const other = new Uint8Array(PERIOD_BYTES).fill(9);
	expect(receiptTag(p, other, "Zoë", 2 ** 31 - 1)).toBe(
		"JLwqhCeRAUQNsCbCbqA6MeC2ZS3AE77LBYXN3S0Cz28",
	);
	expect(fromBase64Url(receiptTag(p, period, "user_1", 7))).toHaveLength(32);
});

it("is another one for another user, head or period, and no derived id of the same texts", () => {
	const tags = [
		receiptTag(p, period, "user_1", 7),
		receiptTag(p, period, "user_2", 7),
		receiptTag(p, period, "user_1", 71),
		receiptTag(p, period.slice().fill(1, 0, 1), "user_1", 7),
		derivedId(p, period, ["user_1", "7"]),
	];
	expect(new Set(tags).size).toBe(tags.length);
});

it("refuses a secret of another length, no user and a version no vault gives", () => {
	expect(() => receiptTag(p, period.slice(1), "user_1", 7)).toThrow();
	expect(() => receiptTag(p, period, "", 7)).toThrow();
	for (const head of [0, -1, 1.5, Number.NaN])
		expect(() => receiptTag(p, period, "user_1", head)).toThrow();
});

it("a turn-off without the lost records has a tag of its own, and a word nobody knows has none", () => {
	const at = (purpose?: ReceiptPurpose) =>
		receiptTag(p, period, "user_1", 7, purpose);
	expect(at("turned-off")).toBe(at());
	expect(at("turned-off-incomplete")).toBe(
		"hiZdbVtJsNyi3L1cP6OqsDquB9t5QPt1xQlQ7lkZkfY",
	);
	for (const purpose of ["", "turned-on", "toString"])
		expect(() => at(purpose as ReceiptPurpose)).toThrow();
});
