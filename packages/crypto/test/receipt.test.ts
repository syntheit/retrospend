// The receipt of an ended protection period. The pinned values come from
// Python: hashlib's keyed blake2b, and an XChaCha20-Poly1305 written from
// draft-irtf-cfrg-xchacha and checked with its vector A.3.1, over the bytes the
// header of receipt.ts names. Not from this library.
import { beforeAll, expect, it } from "vitest";
import {
	derivedId,
	openKnownUploads,
	PERIOD_BYTES,
	type Primitives,
	RECEIPT_KNOWS_CHARS,
	type ReceiptPurpose,
	receiptTag,
	sealKnownUploads,
	toBase64Url,
} from "../src";
import { createWebPrimitives } from "../src/web";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});
const period = Uint8Array.from({ length: PERIOD_BYTES }, (_, i) => i);
const known = { "_b-c": 12, AAAAAAAAAAA: 3 };
const fixed = (): Primitives => ({
	...p,
	randomBytes: (n) => new Uint8Array(n).fill(5),
});

it("is the pinned text and tags of the period, the user, the head and what was known", () => {
	const knows = sealKnownUploads(fixed(), period, "user_1", known);
	expect(knows).toHaveLength(1419);
	expect(toBase64Url(p.blake2b(new TextEncoder().encode(knows), 32))).toBe(
		"qZT_JANMaal-TV7eNAsp1aYSsh5YtFM3U215C6zOtsY",
	);
	expect(receiptTag(p, period, "user_1", { head: 7, knows })).toBe(
		"cVphWt591t4INt7EjfNhlqqJS56OJVWjPU70GOqUifo",
	);
	expect(receiptTag(p, period, "user_1", { head: 8, knows: "x" })).toBe(
		"oaBnqC0RcUXm7vIiSesMJPrsTWZ5Po_LayLgx-WfuMM",
	);
	expect(
		receiptTag(
			p,
			period,
			"user_1",
			{ head: 7, knows },
			"turned-off-incomplete",
		),
	).toBe("DQgz8u3x9xeqvv8R_e9R7CqDlq4oZQhRLsck4EMveD4");
});

it("has another tag for another user, head, period, purpose or knowledge", () => {
	const at = { head: 7, knows: "x" };
	const tags = [
		receiptTag(p, period, "user_1", at),
		receiptTag(p, period, "user_2", at),
		receiptTag(p, period, "user_1", { ...at, head: 71 }),
		receiptTag(p, period, "user_1", { ...at, knows: "y" }),
		receiptTag(p, period, "user_1", at, "turned-off-incomplete"),
		receiptTag(p, period.slice().fill(1, 0, 1), "user_1", at),
		derivedId(p, period, ["user_1", "7"]),
	];
	expect(new Set(tags).size).toBe(tags.length);
	expect(receiptTag(p, period, "user_1", at, "turned-off")).toBe(tags[0]);
});

it("refuses a secret of another length, no user, no knowledge, a version no vault gives and a purpose nobody knows", () => {
	const at = { head: 7, knows: "x" };
	expect(() => receiptTag(p, period.slice(1), "user_1", at)).toThrow();
	expect(() => receiptTag(p, period, "", at)).toThrow();
	expect(() => receiptTag(p, period, "user_1", { ...at, knows: "" })).toThrow();
	for (const head of [0, -1, 1.5, Number.NaN])
		expect(() => receiptTag(p, period, "user_1", { ...at, head })).toThrow();
	for (const purpose of ["", "turned-on", "toString"])
		expect(() =>
			receiptTag(p, period, "user_1", at, purpose as ReceiptPurpose),
		).toThrow();
});

it("says what was known only under its period and to its user, and is always as long", () => {
	const many = Object.fromEntries(
		Array.from({ length: 32 }, (_, n) => [
			`writer-${String(n).padStart(4, "0")}`,
			4_294_967_295,
		]),
	);
	for (const said of [{}, known, many]) {
		const knows = sealKnownUploads(p, period, "user_1", said);
		expect(knows).toHaveLength(RECEIPT_KNOWS_CHARS);
		expect(openKnownUploads(p, period, "user_1", knows)).toEqual(said);
		expect(openKnownUploads(p, period, "user_2", knows)).toBeNull();
		const other = period.slice().fill(9);
		expect(openKnownUploads(p, other, "user_1", knows)).toBeNull();
		const flipped = `${knows.slice(0, 700)}${knows[700] === "A" ? "B" : "A"}${knows.slice(701)}`;
		expect(openKnownUploads(p, period, "user_1", flipped)).toBeNull();
		expect(openKnownUploads(p, period, "user_1", knows.slice(1))).toBeNull();
	}
	expect(openKnownUploads(p, period, "user_1", "")).toBeNull();
});

it("reads nothing out of a text that opens and is no list of counts", () => {
	const knows = sealKnownUploads(p, period, "user_1", known);
	for (const text of ['{"w":0}', '{"w":"1"}', '{"w":1.5}', "[1]", "null"]) {
		const says: Primitives = {
			...p,
			aeadDecrypt: () =>
				Uint8Array.from([0, text.length, ...new TextEncoder().encode(text)]),
		};
		expect(openKnownUploads(says, period, "user_1", knows), text).toBeNull();
	}
});

it("seals no count that is none, and no more writers than fit", () => {
	for (const n of [0, -1, 1.5, Number.NaN])
		expect(() => sealKnownUploads(p, period, "user_1", { w: n })).toThrow();
	const tooMany = Object.fromEntries(
		Array.from({ length: 100 }, (_, n) => [`writer-${n}`, 1]),
	);
	expect(() => sealKnownUploads(p, period, "user_1", tooMany)).toThrow();
});
