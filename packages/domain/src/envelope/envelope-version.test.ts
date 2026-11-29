import { describe, expect, it } from "vitest";
import {
	ENVELOPE_VERSION_COLUMNS,
	ENVELOPE_VERSION_SKIPPED,
} from "./envelope-version";

describe("the envelope version lists", () => {
	it("share no column, and the name is skipped on purpose (a reseal must not park a pending edit)", () => {
		const versioned = new Set<string>(ENVELOPE_VERSION_COLUMNS);
		for (const skipped of Object.keys(ENVELOPE_VERSION_SKIPPED))
			expect(versioned.has(skipped), skipped).toBe(false);
		expect(versioned.has("name")).toBe(false);
		expect(Object.keys(ENVELOPE_VERSION_SKIPPED)).toContain("name");
		expect(versioned.size).toBe(ENVELOPE_VERSION_COLUMNS.length);
	});
});
