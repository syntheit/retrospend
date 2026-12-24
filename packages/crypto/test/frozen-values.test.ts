// Frozen value ids, the payload and its open-time check (src/frozen-values.ts),
// and the vault entity registry. The known answers for the ids are in
// vectors/keys.vectors.json (scripts/gen-keys.mjs) and run through
// runKnownAnswerTests, so the phone checks them too.
import { beforeAll, describe, expect, it } from "vitest";
import {
	CryptoError,
	FROZEN_VALUE_SCHEMA_VERSION,
	type FrozenValuePayload,
	fromHex,
	frozenValueId,
	frozenValueIdKey,
	frozenValueRecord,
	ID_PATTERN,
	type OpenedRecord,
	openRecord,
	type Primitives,
	type RecordContext,
	readFrozenValue,
	sealRecord,
	toHex,
	VAULT_ENTITIES,
} from "../src";
import { runKnownAnswerTests } from "../src/dev";
import { CONTEXT_ACCOUNT, SUBKEY_FROZEN_VALUE_ID } from "../src/keys";
import { createWebPrimitives } from "../src/web";
import vectors from "../vectors/keys.vectors.json";

let p: Primitives;
beforeAll(async () => {
	p = await createWebPrimitives();
});

const frozen = vectors.frozenValues;
const ak = fromHex(frozen.accountKey);
const code = (fn: () => unknown) => {
	try {
		fn();
	} catch (e) {
		return e instanceof CryptoError ? e.code : "other";
	}
	return "none";
};
const idOf = (bookId: string, key: string, accountKey = ak) =>
	frozenValueId(p, frozenValueIdKey(p, accountKey), bookId, key);

describe("the AK subkey", () => {
	it("is kdf id 1 in the reserved rs.ak.v1 context, and the vector matches", () => {
		expect([CONTEXT_ACCOUNT, SUBKEY_FROZEN_VALUE_ID]).toEqual(["rs.ak.v1", 1]);
		expect(toHex(frozenValueIdKey(p, ak))).toBe(frozen.idKey);
		expect(toHex(p.kdfDerive(ak, 1, "rs.ak.v1"))).toBe(frozen.idKey);
	});

	it("is not the key of another subkey id and needs a 32-byte account key", () => {
		expect(toHex(p.kdfDerive(ak, 2, "rs.ak.v1"))).not.toBe(frozen.idKey);
		expect(code(() => frozenValueIdKey(p, ak.slice(1)))).toBe("invalid_input");
		expect(code(() => frozenValueIdKey(p, "x" as unknown as Uint8Array))).toBe(
			"invalid_input",
		);
	});
});

describe("the id", () => {
	it("matches the independently made vectors", () => {
		expect(runKnownAnswerTests(p)).toEqual([]);
		for (const v of frozen.ids) expect(idOf(v.bookId, v.key)).toBe(v.id);
	});

	it("the self-test names an id the build gets wrong", () => {
		const broken: Primitives = {
			...p,
			blake2b: (m, l, k) => {
				const out = p.blake2b(m, l, k);
				out[0] = (out[0] ?? 0) ^ 1;
				return out;
			},
		};
		const failures = runKnownAnswerTests(broken);
		for (const v of frozen.ids) {
			expect(failures).toContain(`frozen value id: ${v.name}`);
		}
	});

	it("keeps (a|b, c) and (a, b|c) apart, which a bare join would not", () => {
		const left = frozen.ids.find((v) => v.name.startsWith("a bar inside"));
		const right = frozen.ids.find((v) => v.name.startsWith("the same text"));
		expect(left && right).toBeTruthy();
		if (!left || !right) return;
		// The case is real: the bare join of both is the same text.
		expect(`${left.bookId}|${left.key}`).toBe(`${right.bookId}|${right.key}`);
		expect(idOf(left.bookId, left.key)).not.toBe(idOf(right.bookId, right.key));
		// And a length cannot be moved between the parts: ("ab", "c") is not ("a", "bc").
		expect(idOf("ab", "c")).not.toBe(idOf("a", "bc"));
	});

	it("is an id the vault accepts, the same every time, and moves with each input", () => {
		const id = idOf("book1", "e1|USD|10|10|2026-11-06|blue");
		expect(id).toHaveLength(43);
		expect(ID_PATTERN.test(id)).toBe(true);
		expect(idOf("book1", "e1|USD|10|10|2026-11-06|blue")).toBe(id);
		expect(idOf("book2", "e1|USD|10|10|2026-11-06|blue")).not.toBe(id);
		expect(idOf("book1", "e1|USD|10|10|2026-11-06|official")).not.toBe(id);
		expect(
			idOf(
				"book1",
				"e1|USD|10|10|2026-11-06|blue",
				ak.map((b) => b ^ 1),
			),
		).not.toBe(id);
	});

	it("refuses an empty, over-long or unencodable text and a wrong id key", () => {
		const idKey = frozenValueIdKey(p, ak);
		expect(code(() => frozenValueId(p, idKey, "", "k"))).toBe("invalid_input");
		expect(code(() => frozenValueId(p, idKey, "b", ""))).toBe("invalid_input");
		expect(code(() => frozenValueId(p, idKey, "b", "k".repeat(1025)))).toBe(
			"invalid_input",
		);
		expect(code(() => frozenValueId(p, idKey, "b", "\ud800"))).toBe(
			"invalid_input",
		);
		expect(code(() => frozenValueId(p, idKey.slice(1), "b", "k"))).toBe(
			"invalid_input",
		);
	});
});

describe("the open-time check", () => {
	const payload: FrozenValuePayload = {
		bookId: "book1",
		key: "e1|USD|10|10|2026-11-06|blue",
		minor: 1500000,
		approximate: false,
		rateDate: "2026-10-01",
	};
	const record = () => frozenValueRecord(payload);
	const opened = (over: Record<string, unknown> = {}, schemaVersion = 1) =>
		({
			schemaVersion,
			record: { ...record(), ...over },
		}) as OpenedRecord;
	const expected = { bookId: payload.bookId, key: payload.key };

	it("a sealed value opens and reads back at the id the caller derived", () => {
		const collectionKey = { keyId: new Uint8Array(16).fill(7), key: ak };
		const ctx: RecordContext = {
			userId: "u1",
			collectionId: VAULT_ENTITIES.frozenValue.collectionId,
			entity: VAULT_ENTITIES.frozenValue.entity,
			recordId: idOf(payload.bookId, payload.key),
			version: 1,
		};
		const sealed = sealRecord(
			p,
			collectionKey,
			ctx,
			FROZEN_VALUE_SCHEMA_VERSION,
			record(),
		);
		const back = openRecord(p, () => ak, ctx, sealed);
		expect(readFrozenValue(back, expected)).toEqual(payload);
		// Another id is another place: the AAD refuses it before the check runs.
		expect(
			code(() =>
				openRecord(
					p,
					() => ak,
					{ ...ctx, recordId: idOf("book2", payload.key) },
					sealed,
				),
			),
		).toBe("decrypt_failed");
	});

	it("a value for another book is missing", () => {
		expect(
			readFrozenValue(opened(), { ...expected, bookId: "book2" }),
		).toBeNull();
	});

	it("a value for another key is missing, and so is one that differs in case", () => {
		expect(
			readFrozenValue(opened(), { ...expected, key: `${payload.key}x` }),
		).toBeNull();
		expect(
			readFrozenValue(opened(), {
				...expected,
				key: payload.key.toUpperCase(),
			}),
		).toBeNull();
	});

	it("a payload of another schema version or shape is missing", () => {
		expect(readFrozenValue(opened({}, 2), expected)).toBeNull();
		expect(readFrozenValue(opened({}, 0), expected)).toBeNull();
		expect(readFrozenValue(opened({ extra: 1 }), expected)).toBeNull();
		const { rateDate: _gone, ...noRateDate } = record();
		expect(
			readFrozenValue({ schemaVersion: 1, record: noRateDate }, expected),
		).toBeNull();
		for (const bad of [
			{ minor: 1.5 },
			{ minor: "1500000" },
			{ minor: Number.MAX_SAFE_INTEGER + 1 },
			{ approximate: "false" },
			{ rateDate: "2026-02-31" },
			{ rateDate: "2026-1-1" },
			{ rateDate: undefined },
			{ bookId: 5 },
			{ key: "" },
		]) {
			expect(readFrozenValue(opened(bad), expected)).toBeNull();
		}
	});

	it("reads a value with no rate date and a negative or zero minor", () => {
		expect(
			readFrozenValue(opened({ rateDate: null }), expected)?.rateDate,
		).toBeNull();
		expect(readFrozenValue(opened({ minor: 0 }), expected)?.minor).toBe(0);
		expect(readFrozenValue(opened({ minor: -5 }), expected)?.minor).toBe(-5);
	});

	it("will not build a record that would not read back", () => {
		for (const bad of [
			{ minor: 1.5 },
			{ minor: Number.NaN },
			{ rateDate: "tomorrow" },
			{ bookId: "" },
		]) {
			expect(code(() => frozenValueRecord({ ...payload, ...bad }))).toBe(
				"invalid_input",
			);
		}
	});
});

describe("the vault entity registry", () => {
	const all = Object.values(VAULT_ENTITIES);

	it("gives every entity its own number, in the range the vault accepts", () => {
		expect(new Set(all.map((e) => e.entity)).size).toBe(all.length);
		for (const e of all) {
			expect(Number.isInteger(e.entity)).toBe(true);
			expect(e.entity).toBeGreaterThanOrEqual(1);
			expect(e.entity).toBeLessThanOrEqual(0xffff);
		}
	});

	it("gives every entity its own collection id, a valid one", () => {
		expect(new Set(all.map((e) => e.collectionId)).size).toBe(all.length);
		for (const e of all) expect(ID_PATTERN.test(e.collectionId)).toBe(true);
	});

	it("keeps the numbers already in use", () => {
		expect(VAULT_ENTITIES.expense).toEqual({
			entity: 1,
			collectionId: "expenses",
		});
		// The collection id is in the AAD of every record: changing it orphans them all.
		expect(VAULT_ENTITIES.frozenValue).toEqual({
			entity: 2,
			collectionId: "frozen-values",
		});
	});

	it("pins the month close entries, and the registry holds exactly these entities", () => {
		expect(VAULT_ENTITIES.monthClose).toEqual({
			entity: 3,
			collectionId: "month-closes",
		});
		expect(VAULT_ENTITIES.monthCloseAck).toEqual({
			entity: 4,
			collectionId: "month-close-acks",
		});
		expect(VAULT_ENTITIES.budgetMovement).toEqual({
			entity: 5,
			collectionId: "budget-movements",
		});
		expect(VAULT_ENTITIES.row).toEqual({ entity: 6, collectionId: "rows" });
		expect(VAULT_ENTITIES.head).toEqual({ entity: 7, collectionId: "head" });
		expect(Object.keys(VAULT_ENTITIES)).toEqual([
			"expense",
			"frozenValue",
			"monthClose",
			"monthCloseAck",
			"budgetMovement",
			"row",
			"head",
		]);
	});
});
