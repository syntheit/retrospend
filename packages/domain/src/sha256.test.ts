import { describe, expect, it } from "vitest";
import { sha256Base64url, sha256Bytes, sha256Hex } from "./sha256";

// Known answers made with node's createHash("sha256") (the server's digest;
// src/server/services/envelope/month-close-domain.test.ts holds the two equal
// live). The lengths sit on the padding edges (55, 56, 64, 120 bytes); the text
// covers multi-byte, an astral character and lone surrogates, which UTF-8
// encoding turns into U+FFFD as TextEncoder does.
const KNOWN: ReadonlyArray<readonly [string, string, string]> = [
	[
		"",
		"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		"47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU",
	],
	[
		"abc",
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		"ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
	],
	[
		"a".repeat(55),
		"9f4390f8d30c2dd92ec9f095b65e2b9ae9b0a925a5258e241c9f1e910f734318",
		"n0OQ-NMMLdkuyfCVtl4rmumwqSWlJY4kHJ8ekQ9zQxg",
	],
	[
		"a".repeat(56),
		"b35439a4ac6f0948b6d6f9e3c6af0f5f590ce20f1bde7090ef7970686ec6738a",
		"s1Q5pKxvCUi21vnjxq8PX1kM4g8b3nCQ73lwaG7Gc4o",
	],
	[
		"a".repeat(64),
		"ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb",
		"_-BU_nrgy23GXDr5th1SCfQ5hR20PQulmXM33xVGaOs",
	],
	[
		"a".repeat(120),
		"2f3d335432c70b580af0e8e1b3674a7c020d683aa5f73aaaedfdc55af904c21c",
		"Lz0zVDLHC1gK8Ojhs2dKfAINaDql9zqq7f3FWvkEwhw",
	],
	[
		"é € 漢字",
		"80acdcdcabf8d6bf4ebd4a565a5df834a2b8a758775f4bf58e57355cd0985765",
		"gKzc3Kv41r9OvUpWWl34NKK4p1h3X0v1jlc1XNCYV2U",
	],
	[
		"pile \u{1F4A9} end",
		"f2d39b580e734aa794056c66a346be6a1b7170d09a4f324e89c169b5bd26e21b",
		"8tObWA5zSqeUBWxmo0a-ahtxcNCaTzJOicFptb0m4hs",
	],
	[
		"lone \ud800 high, \udc00 low",
		"e36a4194658118a61257eb60427f8bb97b5cfffa968fe60f7a5a77ab026fa6cf",
		"42pBlGWBGKYSV-tgQn-LuXtc__qWj-YPelp3qwJvps8",
	],
];

describe("sha256", () => {
	it.each(KNOWN)("hex of %j", (text, hex) => {
		expect(sha256Hex(text)).toBe(hex);
	});

	it("takes bytes as they are, and leaves them alone", () => {
		const bytes = [0xff, 0x00, 0x80];
		const hex = sha256Bytes(bytes)
			.map((b) => b.toString(16).padStart(2, "0"))
			.join("");
		expect(hex).toBe(
			"ef192b7af54e943f206ab27075ec1805384c972c9959fc5820f1fa7d5268fcef",
		);
		expect(bytes).toEqual([0xff, 0x00, 0x80]);
	});

	it.each(KNOWN)(
		"base64url without padding, the form checkpoint prints are stored in, of %j",
		(text, _hex, b64) => {
			expect(sha256Base64url(text)).toBe(b64);
		},
	);
});
