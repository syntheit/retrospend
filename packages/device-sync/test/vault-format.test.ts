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
	sealHead,
	sealOf,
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
		const { era = "", seen = [] } = wire as { era?: string; seen?: string[] };
		expect(openWire(p, keys, wire as WireRecordDto)).toEqual({
			payload,
			seen,
		});
		const nonce = Buffer.from(wire.ciphertext, "base64url").subarray(18, 42);
		const same = { ...p, randomBytes: () => Uint8Array.from(nonce) };
		const base = wire.version - 1;
		const told = payload as Payload;
		const written = era
			? sealWrite(same, keys, wire.id, base, told, { era, seen })
			: sealHead(same, keys, base, told);
		expect(written).toEqual({
			id: wire.id,
			collectionId: wire.collectionId,
			entity: wire.entity,
			baseVersion: wire.version - 1,
			ciphertext: wire.ciphertext,
		});
	},
);

it("finds that the vault adds up to both sums in the head, and makes the same ones", () => {
	const checksum = createChecksum(p, () => keys);
	const held = [row, deletion, head].map((wire) => {
		const seal = { name: sealOf(wire), seen: [] };
		return [wire.id, { s: wire.version, seal }] as const;
	});
	const told = head.payload as Payload;
	expect(checksum.fits(told, held)).toBe(true);
	expect(checksum.isAll(told, held)).toBe(true);
	for (const some of [held.slice(1), []]) {
		expect(checksum.fits(told, some)).toBe(false);
		expect(checksum.isAll(told, some)).toBe(false);
	}
	const { seals, sum } = told;
	expect(checksum.anew(new Map(held), [])).toEqual({ seals, sum });
	// From an empty vault, as a turn-on writes it, but for the versions.
	const writes = held.slice(0, 2).map(([id, h]) => ({
		id,
		seal: h.seal.name,
	}));
	expect(checksum.anew(new Map(), writes).seals).toBe(seals);
	// A head that lacks one of them fits nothing, not even an empty vault.
	const { seals: _seals, ...without } = told;
	expect(checksum.fits(without, held)).toBe(false);
	expect(checksum.fits({}, [])).toBe(false);
	expect(checksum.fits({ seals: checksum.anew(new Map(), []).seals }, [])).toBe(
		true,
	);
});
