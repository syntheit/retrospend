import { describe, expect, it } from "vitest";
import { errorCode } from "./error-code";

describe("errorCode", () => {
	it("is the code, the cause's code or the name, never the message", () => {
		const parse = (() => {
			try {
				JSON.parse("Dr Smith 500");
			} catch (error) {
				return error as Error;
			}
		})();
		expect(parse?.message).toContain("Dr Smith");
		expect(errorCode(parse)).toBe("SyntaxError");
		const refused = Object.assign(new Error("Dr Smith"), { code: "P2002" });
		expect(errorCode(refused)).toBe("P2002");
		// What fetch throws when nobody answers.
		const cause = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
		expect(errorCode(new TypeError("fetch failed", { cause }))).toBe(
			"ECONNREFUSED",
		);
		expect(errorCode(Object.assign(new Error("x"), { code: 7 }))).toBe("Error");
		for (const thrown of ["Dr Smith", null, undefined])
			expect(errorCode(thrown)).toBe("unknown");
	});
});
