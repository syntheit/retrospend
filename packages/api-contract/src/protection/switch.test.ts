import { describe, expect, it } from "vitest";
import { turnProtectionOffSchema, turnProtectionOnSchema } from "./switch";

const KEY = "A".repeat(43);
const head = { id: "head", version: 1, seal: "-_".repeat(16) };
const both = { authKey: KEY, digest: KEY, head };
const on = { ...both, format: 2 };
const receipt = { head: 1, tag: KEY, knows: "A".repeat(1419) };

describe("a commit that switches protection", () => {
	it.each([
		["on", turnProtectionOnSchema, on],
		["off", turnProtectionOffSchema, { ...both, receipt }],
	] as const)(
		"names the head by its nonce as well, turning %s",
		(_, schema, body) => {
			const takes = (seal: unknown) =>
				schema.safeParse({ ...body, head: { ...head, seal } }).success;
			expect(schema.safeParse(body).success).toBe(true);
			for (const bad of [
				undefined,
				null,
				"",
				"A".repeat(31),
				"A".repeat(33),
				`${"A".repeat(31)}=`,
				`${"A".repeat(31)}+`,
			])
				expect(takes(bad), String(bad)).toBe(false);
		},
	);

	it("is taken only from an app that seals the records in the form there is", () => {
		const takes = (body: object) =>
			turnProtectionOnSchema.safeParse(body).success;
		expect(takes(on)).toBe(true);
		// An older app says nothing of it.
		expect(takes(both)).toBe(false);
		for (const format of [1, 3, "2", null])
			expect(takes({ ...both, format }), String(format)).toBe(false);
	});
});
