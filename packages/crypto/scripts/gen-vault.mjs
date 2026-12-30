// Writes packages/crypto/vectors/vault.vectors.json: the format of a protected
// account's vault, all of it in this one place: the keys that name records and
// check the whole (keys.ts, subkeys 3 and 4), the entity numbers and their
// collections (vault-entities.ts), the ids of the head and of the rows, their
// payloads (device-sync records.ts), the label of the period and the print of a
// content (vault-record.ts), and the sums the head carries (set-sum.ts).
//
// Run: node packages/crypto/scripts/gen-vault.mjs, then biome check --write on it.
//
// Independent of the code under test: only lib.mjs, the format text of those
// files, and the constants written out below. A test that holds the code to it
// is packages/device-sync/test/vault-format.test.ts.
//
// CHANGING THE FORMAT ON PURPOSE. Until the first account uses protection that
// is free: change the constant or the rule here as in the code, run this, and
// commit both. Afterwards it is not: a phone with the old app and a vault that
// was written before no longer read, so the old answers must stay valid, and a
// red test here means that the change would lose somebody's records.
import { writeFileSync } from "node:fs";
import { ascii, blake2b, canon, hex, kdf, seal, unhex } from "./lib.mjs";

/** Entity number and collection id of each kind of record. */
const entities = {
	expense: { entity: 1, collectionId: "expenses" },
	frozenValue: { entity: 2, collectionId: "frozen-values" },
	monthClose: { entity: 3, collectionId: "month-closes" },
	monthCloseAck: { entity: 4, collectionId: "month-close-acks" },
	budgetMovement: { entity: 5, collectionId: "budget-movements" },
	row: { entity: 6, collectionId: "rows" },
	head: { entity: 7, collectionId: "head" },
};

const accountKey = hex(Array.from({ length: 32 }, (_, i) => 0x70 + i));
const idKey = kdf(accountKey, 3, "rs.ak.v1");
const sumKey = kdf(accountKey, 4, "rs.ak.v1");

// Each part: its length in UTF-8 as 4 bytes big endian, then the bytes.
const hashOf = (key, parts) =>
	blake2b(
		parts
			.map((text) => {
				const bytes = Buffer.from(text, "utf8");
				const length = Buffer.alloc(4);
				length.writeUInt32BE(bytes.length);
				return hex(Buffer.concat([length, bytes]));
			})
			.join(""),
		32,
		{ key },
	);
const idOf = (parts) => unhex(hashOf(idKey, parts)).toString("base64url");

const headId = idOf(["head"]);
const recordIds = [
	{ table: "Expense", rowId: "4b0c1f0a-0000-4000-8000-000000000001" },
	{ table: "Category", rowId: "clcat0000000000000000001" },
	// A key of two columns is their JSON list.
	{ table: "BudgetRowValue", rowId: '["clbook0000000000000000001","a|USD|1"]' },
].map((at) => ({ ...at, id: idOf([at.table, at.rowId]) }));

// The label of a period: the first 8 bytes of the hash of the word "records"
// under the 32 bytes of the period.
const period = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const era = unhex(hashOf(hex(period), ["records"]))
	.subarray(0, 8)
	.toString("base64url");

// The print of a content: 8 characters of the hash of [["record"], payload],
// without these six names and no others.
const notContent = ["mended", "check", "checked", "era", "seen", "about"];
const printOf = (payload) => {
	const content = Object.fromEntries(
		Object.entries(payload).filter(([name]) => !notContent.includes(name)),
	);
	const text = canon([["record"], content]);
	return unhex(blake2b(ascii(text), 32))
		.toString("base64url")
		.slice(0, 8);
};

// The records themselves, in schema 2, under one record key. Each but the head is
// sealed with `era`, and with `seen` when its writer had seen earlier versions.
const keyId = "a0a1a2a3a4a5a6a7a8a9aaabacadaeaf";
const key = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const userId = "0b1f2e3d-4c5b-4a69-8877-665544332211";
const [expense, category] = recordIds;
const sealed = (kind, recordId, version, nonce, payload, words = {}) => {
	const record = { ...payload, ...words };
	const context = { userId, recordId, version, ...entities[kind] };
	const { base64url } = seal({
		key,
		keyId,
		nonce: nonce.repeat(24),
		schemaVersion: 2,
		context,
		record,
	});
	return {
		id: recordId,
		version,
		...entities[kind],
		payload,
		...words,
		ciphertext: base64url,
	};
};
const lunch = (title, hour) => ({
	table: expense.table,
	row: { id: expense.rowId, title, amount: "12.5" },
	times: { row: `2026-12-24T${hour}:00:00.000Z` },
});
// The third version of a row. Its writer had seen the two before it, the newest
// first, and a later app had left a note.
const row = sealed(
	"row",
	expense.id,
	3,
	"41",
	{ ...lunch("Café", "10"), about: { later: "app" } },
	{
		era,
		seen: [
			`2:${printOf(lunch("Cafe", "09"))}`,
			`1:${printOf(lunch("Lunch", "08"))}`,
		],
	},
);
const deletion = sealed(
	"row",
	category.id,
	2,
	"42",
	{
		table: category.table,
		id: category.rowId,
		deleted: true,
		times: { row: "2026-12-24T11:00:00.000Z" },
	},
	{ era },
);

// The two sums: little endian, modulo 2^256, over every record but the head.
const LIMIT = 1n << 256n;
const numberOf = (hexText) =>
	BigInt(`0x${hex(Buffer.from(unhex(hexText)).reverse())}`);
const added = (terms) =>
	Buffer.from(
		terms
			.reduce((sum, term) => (sum + numberOf(term)) % LIMIT, 0n)
			.toString(16)
			.padStart(64, "0"),
		"hex",
	)
		.reverse()
		.toString("base64url");
const nameOf = ({ ciphertext }) =>
	Buffer.from(ciphertext, "base64url").subarray(18, 42).toString("base64url");
const records = [row, deletion];
// Over the names of the sealings, and over the versions.
const seals = added(
	records.map((r) => hashOf(sumKey, [r.id, "seal", nameOf(r)])),
);
const sum = added(
	records.map((r) => hashOf(sumKey, [r.id, String(r.version)])),
);
const head = sealed("head", headId, 5, "43", {
	period: period.toString("base64url"),
	phones: { "phone-a": "batch-1" },
	seals,
	sum,
});

// The term of one sealing: the hash of the record's id, the word "seal" and the
// name of the sealing. The name is the 24 bytes of the nonce as base64url. A
// record without bytes to read one from counts with an empty name, which is
// framed as four zero bytes and nothing after them.
const sealTerms = [
	{
		id: expense.id,
		seal: Buffer.from(Array.from({ length: 24 }, (_, i) => i)).toString(
			"base64url",
		),
	},
	{ id: expense.id, seal: "" },
].map((of) => ({ ...of, term: hashOf(sumKey, [of.id, "seal", of.seal]) }));

const beside = {
	mended: { from: 1, at: 2 },
	check: true,
	checked: "x",
	era,
	seen: ["1:AAAAAAAA"],
	about: { later: "app" },
};
const plain = lunch("Café", "10");
const prints = [
	["a row", plain],
	["the same row with all six names", { ...plain, ...beside }],
	["another time", { ...plain, times: { row: "2026-12-24T10:00:00.001Z" } }],
	["a name nobody knows yet", { ...plain, later: true }],
	["a deletion", deletion.payload],
	["a record that was given up", { deleted: true, givenUp: true }],
].map(([what, payload]) => ({ what, payload, print: printOf(payload) }));

const about =
	"The format of a protected account's vault. Regenerate with node packages/crypto/scripts/gen-vault.mjs, whose header says when that is allowed.";
writeFileSync(
	new URL("../vectors/vault.vectors.json", import.meta.url),
	`${JSON.stringify({ about, entities, accountKey, idKey, sumKey, headId, recordIds, records: { userId, keyId, key, row, deletion, head }, sealTerms, era, notContent, prints }, null, "\t")}\n`,
);
console.log("wrote vault vectors");
