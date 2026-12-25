import { describe, expect, it } from "vitest";
import {
	CryptoError,
	credentialText,
	looksLikeCredentialText,
	parseCredentialText,
} from "../src";

// The bytes 00 to 0f and 00 to 1f, as in the other sign-in vectors.
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const TEXT = `rsc1:argon2id:65536:3:${SALT}:${SECRET}`;
const CREDENTIAL = {
	kdf: { salt: SALT, memoryKiB: 65536, passes: 3 },
	secret: SECRET,
};

describe("the credential text", () => {
	it("prints and reads one form", () => {
		expect(credentialText(CREDENTIAL)).toBe(TEXT);
		expect(parseCredentialText(TEXT)).toEqual(CREDENTIAL);
	});

	it("reads nothing it would not have printed", () => {
		for (const text of [
			"",
			"Correct horse 1",
			SECRET,
			`${TEXT}:`,
			`${TEXT}\n`,
			` ${TEXT}`,
			TEXT.replace("rsc1", "rsc2"),
			TEXT.replace("rsc1", "rs2"),
			TEXT.replace("argon2id", "argon2i"),
			TEXT.replace(":3:", ":03:"),
			TEXT.replace(":3:", ":3.0:"),
			TEXT.replace("65536", "0x10000"),
			// Another strength, weaker or stronger.
			TEXT.replace("65536:3", "47104:1"),
			TEXT.replace("65536:3", "65536:2"),
			TEXT.replace("65536:3", "131072:3"),
			// A salt and a secret of another length, or with loose last bits.
			TEXT.replace(SALT, SALT.slice(1)),
			TEXT.replace(SALT, `${SALT.slice(0, -1)}x`),
			TEXT.slice(0, -1),
			`${TEXT.slice(0, -1)}9`,
		])
			expect(parseCredentialText(text), text).toBeNull();
	});

	it("does not print what it would not read", () => {
		const { kdf } = CREDENTIAL;
		for (const bad of [
			{ kdf, secret: "Correct horse 1" },
			{ kdf: { ...kdf, passes: 2 }, secret: SECRET },
			{ kdf: { ...kdf, salt: "AAAA" }, secret: SECRET },
		])
			expect(() => credentialText(bad)).toThrow(CryptoError);
	});

	it("tells a broken credential text from typed text", () => {
		expect(looksLikeCredentialText(TEXT.slice(0, 30))).toBe(true);
		expect(looksLikeCredentialText("Correct horse 1")).toBe(false);
		expect(looksLikeCredentialText(SECRET)).toBe(false);
	});
});
