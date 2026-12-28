import { inspect } from "node:util";
import { DatabaseError } from "pg";
import { describe, expect, it } from "vitest";
import "./safe-inspect";

const refused = () =>
	Object.assign(new DatabaseError("Failing row: Zoraida", 1, "error"), {
		code: "23514",
		detail: "Zoraida",
	});
const wrapped = () => new Error("wrapped: Zoraida", { cause: refused() });
type Patched = { [inspect.custom]?: unknown };

describe("how errors print", () => {
	it("a database error, alone or wrapped, without its values", () => {
		for (const error of [refused(), wrapped()]) {
			expect(inspect(error)).not.toContain("Zoraida");
			expect(inspect(error)).toContain("23514");
		}
	});

	it("still so when Next sets its own way after this, which every other error keeps", async () => {
		// What `next start` loads first, its own printer among it.
		await import("next/dist/server/node-environment");
		expect(inspect(wrapped())).not.toContain("Zoraida");
		expect(inspect(wrapped())).toContain("23514");
		expect(inspect(new RangeError("too far"))).toContain("RangeError: too far");

		(Error.prototype as Patched)[inspect.custom] = () => "Next's own way";
		expect(inspect(new Error("x"))).toBe("Next's own way");
		expect(inspect(wrapped())).toContain("23514");
	});

	it("an error with a way of its own keeps it, for itself only", () => {
		const own = new Error("x");
		(own as Patched)[inspect.custom] = () => "mine";
		expect(inspect(own)).toBe("mine");
		expect(inspect(new Error("x"))).not.toBe("mine");
	});
});
