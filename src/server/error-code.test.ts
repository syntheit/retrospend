import { describe, expect, it } from "vitest";
import { describeError, errorCode } from "./error-code";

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

describe("describeError", () => {
	const firstLine = (error: unknown) => describeError(error).split("\n")[0];

	it("names each error of a chain and where the first one was thrown", () => {
		const first = Object.assign(new TypeError("Dr Smith"), { code: "E_A" });
		const line = describeError(
			new Error("Dr Smith's", { cause: new Error("Smith", { cause: first }) }),
		);
		expect(line.split("\n")[0]).toBe(
			"Error, caused by Error, caused by TypeError E_A",
		);
		expect(line).toMatch(/\n {4}at .*error-code\.test\.ts/);
		expect(line).not.toContain("Smith");
	});

	it("drops a code or a name that is a sentence", () => {
		const odd = Object.assign(new Error("x"), {
			code: "Dinner with Ana",
			table: 'user" (Ana)',
			constraint: "user_email_key",
		});
		expect(firstLine(odd)).toBe("Error user_email_key");
	});

	it("reads the table and the constraint in Postgres' own sentences only", () => {
		const said = (code: string) =>
			firstLine(
				Object.assign(
					new Error('new row for relation "user" violates constraint "Ana"'),
					{ code },
				),
			);
		expect(said("23514")).toBe("Error 23514 user Ana");
		// Raised by a function of ours, which may quote anything.
		expect(said("P0001")).toBe("Error P0001");
	});

	it("names the ones an error gathers or holds in a field", () => {
		const [a, b] = [new RangeError("Smith"), new TypeError("Smith")];
		const held = Object.assign(new Error("Smith"), { reason: b });
		expect(firstLine(new AggregateError([a, held], "Smith"))).toBe(
			"AggregateError, caused by RangeError, caused by Error, caused by TypeError",
		);
	});

	it("does not fail on an error with a getter that throws", () => {
		const odd = Object.defineProperty(new RangeError("Smith"), "state", {
			enumerable: true,
			get() {
				throw new Error("Smith");
			},
		});
		expect(firstLine(odd)).toBe("RangeError");
	});

	it("says something of what is no error, and ends on a circle", () => {
		expect(describeError("Dr Smith")).toBe("string");
		expect(describeError(null)).toBe("object");
		expect(describeError({ name: "Dr Smith" })).toBe("object");
		const round = new Error("a");
		round.cause = round;
		expect(firstLine(round)).toBe("Error");
	});
});
