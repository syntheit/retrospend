// The vault's own format against answers that no code of ours made
// (packages/crypto/scripts/gen-vault.mjs). Everywhere else both sides of a test
// derive with the same code, so a drift moves both and nothing goes red, while
// every protected account in the field would find no head and no record.
import {
	fromHex,
	rowIdKey,
	setSumKey,
	toHex,
	VAULT_ENTITIES,
} from "@retrospend/crypto";
import vectors from "@retrospend/crypto/vectors/vault.vectors.json";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { beforeAll, expect, it } from "vitest";
import { createChecksum } from "../src/checksum";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	rowIdOf,
	sealWrite,
	type WireRecordDto,
} from "../src/records";
import type { Keys } from "../src/types";

const { row, deletion, head } = vectors.records;
let p: Awaited<ReturnType<typeof createWebPrimitives>>;
let keys: Keys;
beforeAll(async () => {
	p = await createWebPrimitives();
	const accountKey = fromHex(vectors.accountKey);
	const recordKey = {
		keyId: fromHex(vectors.records.keyId),
		key: fromHex(vectors.records.key),
	};
	keys = {
		userId: vectors.records.userId,
		sealWith: recordKey,
		find: (id) =>
			toHex(id) === vectors.records.keyId ? recordKey.key : undefined,
		idKey: rowIdKey(p, accountKey),
		sumKey: setSumKey(p, accountKey),
	};
});

it("names records and sums the vault under subkeys 3 and 4 of the account key", () => {
	expect(toHex(keys.idKey)).toBe(vectors.idKey);
	expect(toHex(keys.sumKey)).toBe(vectors.sumKey);
});

it("keeps every entity's number and collection", () => {
	expect(VAULT_ENTITIES).toEqual(vectors.entities);
});

it("finds the head and each row under the id they have", () => {
	expect(headId(p, keys)).toBe(vectors.headId);
	for (const { table, rowId, id } of vectors.recordIds)
		expect(recordId(p, keys, table, rowId), table).toBe(id);
	const [, , pair] = vectors.recordIds;
	const [bookId, key] = JSON.parse(pair?.rowId ?? "[]");
	expect(rowIdOf("BudgetRowValue", { bookId, key })).toBe(pair?.rowId);
});

it.each([
	["a row", row],
	["a deletion", deletion],
	["the head", head],
])(
	"reads %s that was sealed before, and seals the same bytes",
	(_, { payload, ...wire }) => {
		expect(openWire(p, keys, wire as WireRecordDto)).toEqual({
			payload,
			seen: [],
		});
		const nonce = Buffer.from(wire.ciphertext, "base64url").subarray(18, 42);
		const written = sealWrite(
			{ ...p, randomBytes: () => Uint8Array.from(nonce) },
			keys,
			wire.id,
			wire.version - 1,
			payload as Payload,
		);
		expect(written).toEqual({
			id: wire.id,
			collectionId: wire.collectionId,
			entity: wire.entity,
			baseVersion: wire.version - 1,
			ciphertext: wire.ciphertext,
		});
	},
);

it("finds that the vault adds up to the sum in the head", () => {
	const checksum = createChecksum(p, () => keys);
	const held = [row, deletion, head].map(
		({ id, version }) => [id, { s: version }] as const,
	);
	expect(checksum.fits(head.payload as Payload, held)).toBe(true);
	expect(checksum.fits(head.payload as Payload, held.slice(1))).toBe(false);
});
