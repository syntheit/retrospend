import { describe, expect, it } from "vitest";
import type { EnvelopeTargetDto } from "./dto";
import { limitKind } from "./limit";

const ars = (minor: number) => ({ minor, currency: "ARS" });
const target = { kind: "MONTHLY" } as EnvelopeTargetDto;

describe("limitKind", () => {
	it("is standing with a target, whatever is assigned", () => {
		for (const minor of [0, 5_000_000, -100])
			expect(limitKind({ target, assigned: ars(minor) })).toBe("standing");
	});

	it("is none without a target and with nothing assigned", () => {
		expect(limitKind({ target: null, assigned: ars(0) })).toBe("none");
	});

	it("is for the month without a target when money is assigned", () => {
		for (const minor of [8_000_000, -100])
			expect(limitKind({ target: null, assigned: ars(minor) })).toBe("month");
	});
});
