/**
 * Whatever a vault holds must fit when it is sent back, or an account that
 * filled its vault could never turn protection off.
 */
import {
	STAGED_MAX_BYTES,
	STAGED_MAX_ROWS,
	VAULT_MAX_BYTES,
	VAULT_MAX_RECORDS,
} from "@retrospend/api-contract";
import { sealedSize } from "@retrospend/crypto";
import { describe, expect, it } from "vitest";
import { Keyring, sealField } from "~/server/crypto/field-crypto";

const keyring = new Keyring([{ id: 1, key: Buffer.alloc(32, 7) }]);

describe("a full vault", () => {
	it("fits among the rows that wait for a turn-off, sealed at rest or not", () => {
		expect(STAGED_MAX_ROWS).toBeGreaterThanOrEqual(VAULT_MAX_RECORDS);
		// Around every edge of a record's 64-byte steps, and a long one.
		const lengths = [...Array(200).keys(), 5_000, 100_000];
		// A record writes a letter outside ASCII as six, so it can only be longer.
		const titles = lengths.flatMap((n) => ["x".repeat(n), "é".repeat(n)]);
		for (const title of titles) {
			const row = { table: "Expense", row: { title } };
			const text = JSON.stringify(row);
			const stored = sealField(keyring, text, {
				table: "protection_restore_row",
				column: "rowText",
				rowId: "x",
			});
			for (const kept of [text, stored])
				expect(Buffer.byteLength(kept) / sealedSize(row)).toBeLessThanOrEqual(
					STAGED_MAX_BYTES / VAULT_MAX_BYTES,
				);
		}
	});
});
