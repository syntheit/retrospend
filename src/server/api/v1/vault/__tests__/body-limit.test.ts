import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	IMPORT_MAX_BYTES,
	VAULT_MAX_BATCH_BYTES,
	VAULT_MAX_RECORD_BYTES,
	VAULT_MAX_WRITES,
} from "@retrospend/api-contract";
import {
	HEADER_BYTES,
	MAX_PLAINTEXT_BYTES,
	TAG_BYTES,
} from "@retrospend/crypto";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { VAULT_WRITES_BODY_LIMIT } from "../body-limit";

describe("the vault write body cap", () => {
	it("holds a full batch: 24 MiB of ciphertext as base64url and 10,000 writes of JSON", () => {
		// The longest write JSON around a ciphertext: ids of 64, entity 65535, base 2^31-2.
		const wrapper = JSON.stringify({
			writes: [
				{
					id: "i".repeat(64),
					collectionId: "c".repeat(64),
					entity: 65535,
					baseVersion: 2 ** 31 - 2,
					ciphertext: "",
				},
			],
		}).length;
		const longestBody =
			Math.ceil((VAULT_MAX_BATCH_BYTES * 4) / 3) +
			VAULT_MAX_WRITES * (wrapper - "{writes:[]}".length) +
			// each record's own rounding up to a whole character
			VAULT_MAX_WRITES * 2;
		expect(VAULT_WRITES_BODY_LIMIT).toBeGreaterThanOrEqual(longestBody);
	});

	it("the proxy holds no more than an import needs, and the vault's larger body never meets it", () => {
		const config = readFileSync(join(REPO_ROOT, "next.config.js"), "utf8");
		const mb = Number(/proxyClientMaxBodySize:\s*"(\d+)mb"/.exec(config)?.[1]);
		// Every caller can make the server hold this much, 20 of them 20 times it.
		expect(mb).toBe(12);
		expect(IMPORT_MAX_BYTES).toBeLessThan((mb - 1) * 1024 * 1024);
		// About 36.1 MB, as the route says.
		expect(VAULT_WRITES_BODY_LIMIT).toBeGreaterThan(36_100_000);
		expect(VAULT_WRITES_BODY_LIMIT).toBeLessThan(36_200_000);
	});

	it("allows a record of the largest size the format makes", () => {
		expect(VAULT_MAX_RECORD_BYTES).toBe(
			HEADER_BYTES + TAG_BYTES + MAX_PLAINTEXT_BYTES,
		);
	});
});
