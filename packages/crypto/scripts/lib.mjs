// Shared by the vector generators: XChaCha20-Poly1305 built from node:crypto
// ChaCha20-Poly1305 and a hand-written HChaCha20, BLAKE2b and the key
// derivation from python3 hashlib, canonical JSON and the sealed record. What
// has a published vector is checked against it every time this loads.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";

export const unhex = (s) => Buffer.from(s, "hex");
const rotl = (x, n) => ((x << n) | (x >>> (32 - n))) >>> 0;

function hchacha20(key, nonce16) {
	const s = new Uint32Array(16);
	s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
	for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
	for (let i = 0; i < 4; i++) s[12 + i] = nonce16.readUInt32LE(i * 4);
	const qr = (a, b, c, d) => {
		s[a] = (s[a] + s[b]) >>> 0;
		s[d] = rotl(s[d] ^ s[a], 16);
		s[c] = (s[c] + s[d]) >>> 0;
		s[b] = rotl(s[b] ^ s[c], 12);
		s[a] = (s[a] + s[b]) >>> 0;
		s[d] = rotl(s[d] ^ s[a], 8);
		s[c] = (s[c] + s[d]) >>> 0;
		s[b] = rotl(s[b] ^ s[c], 7);
	};
	for (let i = 0; i < 10; i++) {
		qr(0, 4, 8, 12);
		qr(1, 5, 9, 13);
		qr(2, 6, 10, 14);
		qr(3, 7, 11, 15);
		qr(0, 5, 10, 15);
		qr(1, 6, 11, 12);
		qr(2, 7, 8, 13);
		qr(3, 4, 9, 14);
	}
	const out = Buffer.alloc(32);
	for (let i = 0; i < 4; i++) out.writeUInt32LE(s[i], i * 4);
	for (let i = 0; i < 4; i++) out.writeUInt32LE(s[12 + i], 16 + i * 4);
	return out;
}

export function xchacha(key, nonce24, plaintext, aad) {
	const subkey = hchacha20(key, nonce24.subarray(0, 16));
	const nonce12 = Buffer.concat([Buffer.alloc(4), nonce24.subarray(16)]);
	const c = crypto.createCipheriv("chacha20-poly1305", subkey, nonce12, {
		authTagLength: 16,
	});
	c.setAAD(aad, { plaintextLength: plaintext.length });
	return Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
}

// draft-irtf-cfrg-xchacha-03 appendix A.3.1, verbatim.
const draft = xchacha(
	unhex("808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f"),
	unhex("404142434445464748494a4b4c4d4e4f5051525354555657"),
	Buffer.from(
		"Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
	),
	unhex("50515253c0c1c2c3c4c5c6c7"),
);
if (
	draft.toString("hex") !==
	"bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52ec0875924c1c7987947deafd8780acf49"
) {
	throw new Error("hand XChaCha20 does not match the IETF draft vector");
}

export const hex = (b) => Buffer.from(b).toString("hex");
export const check = (what, got, want) => {
	if (got !== want) throw new Error(`self-check failed: ${what}`);
};

// BLAKE2b via python3 hashlib. Arguments are hex strings.
const PY = `
import sys, json, hashlib
a = json.load(sys.stdin)
h = hashlib.blake2b(bytes.fromhex(a["msg"]), digest_size=a["size"], key=bytes.fromhex(a["key"]), salt=bytes.fromhex(a["salt"]), person=bytes.fromhex(a["person"]))
print(h.hexdigest())`;
export const blake2b = (
	msgHex,
	size,
	{ key = "", salt = "", person = "" } = {},
) =>
	execFileSync("python3", ["-I", "-c", PY], {
		input: JSON.stringify({ msg: msgHex, size, key, salt, person }),
	})
		.toString()
		.trim();
export const ascii = (s) => Buffer.from(s, "latin1").toString("hex");

check(
	"BLAKE2b RFC 7693 appendix A",
	blake2b(ascii("abc"), 64),
	"ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
);

// crypto_kdf_blake2b: BLAKE2b(empty message, key = master, salt = LE64(id) padded
// to 16 bytes, personal = context padded to 16 bytes), output = subkey length.
export const kdf = (masterHex, id, context, length = 32) => {
	if (context.length !== 8) throw new Error("context must be 8 characters");
	const salt = Buffer.alloc(16);
	salt.writeBigUInt64LE(BigInt(id));
	const person = Buffer.alloc(16);
	person.write(context, "latin1");
	return blake2b("", length, {
		key: masterHex,
		salt: hex(salt),
		person: hex(person),
	});
};

// Canonical JSON written from the spec sentence, not from format.ts: keys
// sorted by UTF-16 code unit, no spaces, ASCII only (every UTF-16 unit outside
// 0x20..0x7e is a lowercase \uXXXX escape). Vectors use integers only.
export function canon(v) {
	if (v === null || typeof v === "boolean") return String(v);
	if (typeof v === "number") return String(v);
	if (typeof v === "string") {
		const short = {
			34: '\\"',
			92: "\\\\",
			8: "\\b",
			9: "\\t",
			10: "\\n",
			12: "\\f",
			13: "\\r",
		};
		let out = '"';
		for (let i = 0; i < v.length; i++) {
			const c = v.charCodeAt(i);
			if (short[c]) out += short[c];
			else if (c < 0x20 || c > 0x7e)
				out += `\\u${c.toString(16).padStart(4, "0")}`;
			else out += v[i];
		}
		return `${out}"`;
	}
	if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`;
	return `{${Object.entries(v)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([k, x]) => `${canon(k)}:${canon(x)}`)
		.join(",")}}`;
}

// AAD: "rs.v1|" + hex of header bytes 0..17 (version 01, algorithm 01, keyId)
// + "|userId|collectionId|entity|recordId|version".
export function seal(c) {
	const aad = [
		"rs.v1",
		`0101${c.keyId}`,
		c.context.userId,
		c.context.collectionId,
		c.context.entity,
		c.context.recordId,
		c.context.version,
	].join("|");
	const json = canon(c.record);
	const body = Buffer.concat([
		Buffer.from([c.schemaVersion >> 8, c.schemaVersion & 255]),
		Buffer.from(json, "latin1"),
	]);
	const padded = Buffer.alloc((Math.floor(body.length / 64) + 1) * 64);
	body.copy(padded);
	padded[body.length] = 0x80;
	const key = unhex(c.key);
	const nonce = unhex(c.nonce);
	const sealed = Buffer.concat([
		Buffer.from([1, 1]),
		unhex(c.keyId),
		nonce,
		xchacha(key, nonce, padded, Buffer.from(aad, "latin1")),
	]);
	return {
		...c,
		aad,
		canonicalJson: json,
		paddedPlaintext: padded.toString("hex"),
		sealed: sealed.toString("hex"),
		base64url: sealed.toString("base64url"),
	};
}
