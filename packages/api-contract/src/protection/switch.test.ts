import { describe, expect, it } from "vitest";
import { turnProtectionOffSchema, turnProtectionOnSchema } from "./switch";

const KEY = "A".repeat(43);
const head = { id: "head", version: 1, seal: "-_".repeat(16) };
const on = { authKey: KEY, digest: KEY, head };
const receipt = { head: 1, tag: KEY, knows: "A".repeat(1419) };

describe("a commit that switches protection", () => {
	it.each([
		["on", turnProtectionOnSchema, on],
		["off", turnProtectionOffSchema, { ...on, receipt }],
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
});
