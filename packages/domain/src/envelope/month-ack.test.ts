import { describe, expect, it } from "vitest";
import {
	AckAboveRevision,
	type AckState,
	mergeAck,
	needsAck,
} from "./month-ack";

const T1 = "2026-11-10T12:00:00.000Z";
const T2 = "2026-11-12T09:30:00.000Z";
const at = (ackRevision: number, acknowledgedAt = T1): AckState => ({
	ackRevision,
	acknowledgedAt,
});

describe("mergeAck", () => {
	it("a first Done keeps the revision asked and the time", () => {
		expect(mergeAck(null, { revision: 1 }, { revision: 1 }, T1)).toEqual(at(1));
	});

	it("a Done for the new revision raises the ack", () => {
		expect(mergeAck(at(1), { revision: 2 }, { revision: 2 }, T2)).toEqual(
			at(2, T2),
		);
	});

	it("a stale Done for revision 1 against an ack of revision 2 keeps 2 and moves the time", () => {
		// The close is at revision 2 and was acknowledged at 2 on one device; a
		// second device that still shows revision 1 taps Done afterwards.
		expect(mergeAck(at(2, T1), { revision: 1 }, { revision: 2 }, T2)).toEqual(
			at(2, T2),
		);
	});

	it("refuses a revision above the close's, keeping nothing", () => {
		expect(() => mergeAck(at(1), { revision: 3 }, { revision: 2 }, T2)).toThrow(
			AckAboveRevision,
		);
		expect(() => mergeAck(null, { revision: 2 }, { revision: 1 }, T2)).toThrow(
			AckAboveRevision,
		);
	});

	it("refuses a revision that is not a positive integer", () => {
		for (const revision of [
			0,
			-1,
			1.5,
			Number.NaN,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			expect(() => mergeAck(null, { revision }, { revision: 2 }, T1)).toThrow(
				RangeError,
			);
			expect(() => mergeAck(null, { revision: 1 }, { revision }, T1)).toThrow(
				RangeError,
			);
		}
	});
});

describe("needsAck", () => {
	it("waits with no ack and after a revision, clears at the close's revision", () => {
		expect(needsAck(null, { revision: 1 })).toBe(true);
		expect(needsAck(undefined, { revision: 1 })).toBe(true);
		expect(needsAck(at(1), { revision: 1 })).toBe(false);
		expect(needsAck(at(1), { revision: 2 })).toBe(true);
		expect(needsAck(at(2), { revision: 2 })).toBe(false);
	});
});
