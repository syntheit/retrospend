/**
 * The device's placeholder version follows the server's count (the trigger
 * envelope_version_moves over ENVELOPE_VERSION_COLUMNS, and a rename's SQL
 * increment): one step for a write that changes a column in the list or names
 * a rename, however many of them it does together, and none for anything else.
 */
import { ENVELOPE_VERSION_COLUMNS } from "@retrospend/domain/envelope/envelope-version";
import { describe, expect, it } from "vitest";
import {
	movesEnvelopeVersion,
	withLocalEnvelopeVersion,
} from "./envelope-version-local";
import { fixtureRow } from "./fixtures";

const row = { ...fixtureRow("envelopes", "e1"), version: 4 };

/** A value for each version column that differs from the fixture's. */
const CHANGED: Record<(typeof ENVELOPE_VERSION_COLUMNS)[number], unknown> = {
	groupId: "grp-2",
	icon: "star",
	color: "teal",
	kind: "BILL",
	sortOrder: 9,
	targetAmount: "1",
	targetMode: "SET_ASIDE",
	targetCadence: "WEEK",
	targetMonthlyAmount: "5",
	targetCurrency: "USD",
	targetDueDate: new Date("2026-12-20T00:00:00Z"),
	targetRepeat: "MONTHLY",
	targetStartMonth: 202612,
	targetTemplateId: "t",
	targetLiabilityId: "l",
	leftoverRule: "RETURN",
	leftoverSweepToId: "s",
	wealthAccountId: "w",
	wealthDedicated: true,
	archivedAt: new Date("2026-11-01T00:00:00Z"),
};

describe("withLocalEnvelopeVersion", () => {
	it.each(ENVELOPE_VERSION_COLUMNS)("%s moves the version by one", (column) => {
		const after = { ...row, [column]: CHANGED[column] };
		expect(movesEnvelopeVersion(row, after, false)).toBe(true);
		expect(withLocalEnvelopeVersion(row, after, false).version).toBe(5);
	});

	it("a rename moves it by one, even to the same name", () => {
		expect(withLocalEnvelopeVersion(row, { ...row }, true).version).toBe(5);
		expect(
			withLocalEnvelopeVersion(row, { ...row, name: "Other" }, true).version,
		).toBe(5);
	});

	it("a rename together with a regroup and a target moves it once", () => {
		const after = {
			...row,
			name: "Other",
			groupId: "grp-2",
			sortOrder: 9,
			kind: "BILL",
			targetAmount: "1",
		};
		expect(withLocalEnvelopeVersion(row, after, true).version).toBe(5);
	});

	it("a name alone that is not named as a rename, and a decimal that is the same value, move nothing", () => {
		expect(
			withLocalEnvelopeVersion(row, { ...row, name: "Other" }, false).version,
		).toBe(4);
		const decimal = { ...row, targetAmount: "1500" };
		expect(
			withLocalEnvelopeVersion(
				decimal,
				{ ...decimal, targetAmount: "1500.00" },
				false,
			).version,
		).toBe(4);
	});

	it("a row with no number version keeps none: it never becomes a number by a guess", () => {
		const legacy = { ...row, version: undefined } as never;
		expect(
			withLocalEnvelopeVersion(legacy, { ...row, kind: "BILL" }, true).version,
		).toBeUndefined();
	});
});
