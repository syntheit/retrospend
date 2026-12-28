// Writes packages/crypto/vectors/format.vectors.json: the golden vectors for
// the sealed record format (src/format.ts, spike section 4.5).
//
// Run: node packages/crypto/scripts/gen-format.mjs
//
// Independent of the code under test and of libsodium. It rebuilds the layout
// from the spec text with its own canonical JSON, padding and base64url, and
// seals with node:crypto (OpenSSL) ChaCha20-Poly1305 behind a hand-written
// HChaCha20 (the XChaCha20 construction of draft-irtf-cfrg-xchacha). Before
// writing anything it checks that construction against the draft's own test
// vector (appendix A.3.1), so a mistake in the hand-written part stops the run.
import { writeFileSync } from "node:fs";
import { seal } from "./lib.mjs";

const source =
	"packages/crypto/scripts/gen-format.mjs: node:crypto chacha20-poly1305 behind a hand HChaCha20 (checked against the IETF draft vector), own canonical JSON, padding and base64url";
const ids = {
	userId: "0b1f2e3d-4c5b-4a69-8877-665544332211",
	collectionId: "c0ffee00-1111-4222-8333-444455556666",
	recordId: "11112222-3333-4444-8555-666677778888",
};
const base = {
	source,
	key: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
	keyId: "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf",
	nonce: "404142434445464748494a4b4c4d4e4f5051525354555657",
	schemaVersion: 1,
};
const at = (entity, version) => ({ ...ids, entity, version });

const records = [
	{
		name: "expense with keys out of order",
		context: at(1, 3),
		record: {
			title: "Coffee",
			amount: { minor: 450, currency: "ARS" },
			date: "2026-11-03",
			note: null,
			refund: false,
			tags: ["a", "b"],
		},
	},
	{
		name: "non-ASCII text and escapes",
		schemaVersion: 2,
		context: at(2, 1),
		record: { title: 'Café 咖啡 😀 "q" \\ \n\tend', z: 0 },
	},
	{ name: "empty record", context: at(1, 0), record: {} },
	{
		name: "pad byte is the last byte of the bucket (61 bytes of JSON)",
		context: at(1, 3),
		record: { k: "x".repeat(53) },
	},
	{
		name: "pad byte opens a second bucket (62 bytes of JSON)",
		context: at(1, 3),
		record: { k: "x".repeat(54) },
	},
	{
		name: "large amount and negative number, other key and nonce",
		key: "a0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf",
		keyId: "00000000000000000000000000000001",
		nonce: "101112131415161718191a1b1c1d1e1f2021222324252627",
		context: at(65535, 9007199254740991),
		record: {
			amount: { minor: 9007199254740991, currency: "JPY" },
			delta: -12,
		},
	},
].map((r) => seal({ ...base, ...r }));

const about =
	"Golden vectors for the sealed record format (@retrospend/crypto src/format.ts), spike section 4.5. A build must reproduce `sealed` from the inputs, open it to `record`, and encode it to `base64url`. Regenerate with packages/crypto/scripts/gen-format.mjs.";
writeFileSync(
	new URL("../vectors/format.vectors.json", import.meta.url),
	`${JSON.stringify({ about, records }, null, "\t")}\n`,
);
console.log(`wrote ${records.length} format vectors`);
