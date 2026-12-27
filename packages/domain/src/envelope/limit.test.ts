import { describe, expect, it } from "vitest";
import type { EnvelopeTargetDto } from "./dto";
import { limitKind } from "./limit";

const target = { kind: "MONTHLY" } as EnvelopeTargetDto;

describe("limitKind", () => {
	it("is standing with a target", () => {
		expect(limitKind({ target, hasLimit: true })).toBe("standing");
	});

	it("is for the month when the server says there is one and no target", () => {
		expect(limitKind({ target: null, hasLimit: true })).toBe("month");
	});

	it("is none when the server says so", () => {
		expect(limitKind({ target: null, hasLimit: false })).toBe("none");
	});

	it("reads by the target when an older server says nothing", () => {
		expect(limitKind({ target })).toBe("standing");
		expect(limitKind({ target: null })).toBe("none");
	});
});
