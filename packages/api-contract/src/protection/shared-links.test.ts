import { describe, expect, it } from "vitest";
import { SEALED_COLUMNS, SEALED_COLUMNS_MODELS } from "./inventory";
import { sharedLinkOf, withSharedLinks } from "./shared-links";

/** A share as the route sends it to the person whose it is. */
const sent = {
	id: "s1",
	transactionId: "t1",
	participantType: "user",
	participantId: "u1",
	shareAmount: "12.5",
	sharePercentage: null,
	shareUnits: null,
	verificationStatus: "ACCEPTED",
	verifiedAt: null,
	rejectionReason: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	hasUnseenChanges: true,
	categoryId: null,
	categorySource: null,
};
const share = { ...sent, categoryId: "c1", categorySource: "USER" };

describe("P53: the person's links from shared costs", () => {
	it("P53: come off a row and go back on it unchanged", () => {
		const link = sharedLinkOf("SplitParticipant", share);
		expect(link).toEqual({
			table: "SplitParticipant",
			row: { id: "s1", categoryId: "c1", categorySource: "USER" },
		});
		expect(
			withSharedLinks(
				[{ table: "SplitParticipant", id: "s1", row: sent }],
				link ? [link] : [],
			),
		).toEqual([{ table: "SplitParticipant", id: "s1", row: share }]);
	});

	it("a row with no link has no record, and neither has a table without links", () => {
		expect(
			sharedLinkOf("Settlement", { id: "x", forgiveEnvelopeId: null }),
		).toBeNull();
		expect(sharedLinkOf("Payment", { id: "p" })).toBeNull();
	});

	it("a link that names nothing is still a record: a routing, or a source with no category", () => {
		for (const [table, row] of [
			[
				"ProjectParticipant",
				{
					id: "m",
					budgetRouting: "NOT_IN_BUDGET",
					budgetEnvelopeId: null,
					excludeFromAnalytics: false,
				},
			],
			[
				"SplitParticipant",
				{ id: "s", categoryId: null, categorySource: "USER" },
			],
		] as const) {
			const link = sharedLinkOf(table, row);
			expect(link).toEqual({ table, row });
			const [back] = withSharedLinks(
				[{ table, row: { id: row.id } }],
				link ? [link] : [],
			);
			expect(back?.row).toMatchObject(row);
		}
		expect(
			sharedLinkOf("ProjectParticipant", {
				id: "m",
				budgetRouting: "CATEGORY",
				budgetEnvelopeId: null,
				excludeFromAnalytics: false,
			}),
		).toBeNull();
	});

	it("a row without a link gets the empty values, and a link goes on its own row only", () => {
		const [first, other] = withSharedLinks(
			[
				{ table: "ProjectParticipant", row: { id: "a" } },
				{ table: "Settlement", row: { id: "b" } },
			],
			[
				{
					table: "ProjectParticipant",
					row: {
						id: "b",
						budgetRouting: "ENVELOPE",
						budgetEnvelopeId: "e",
						excludeFromAnalytics: true,
					},
				},
				{ table: "Settlement", row: { id: "gone", forgiveEnvelopeId: "e" } },
			],
		);
		expect(first?.row).toMatchObject({
			id: "a",
			budgetRouting: "CATEGORY",
			budgetEnvelopeId: null,
			excludeFromAnalytics: false,
		});
		expect(other?.row).toMatchObject({ id: "b", forgiveEnvelopeId: null });
	});

	it("the user row gets its sealed settings and reads as unprotected on the phone", () => {
		const income = {
			id: "u",
			monthlyIncome: "10",
			monthlyIncomeCurrency: "ARS",
			defaultAccounts: null,
		};
		const link = sharedLinkOf("User", income);
		const [row] = withSharedLinks(
			[{ table: "User", row: { id: "u", protectionState: null } }],
			link ? [link] : [],
		);
		expect(row?.row).toMatchObject({ ...income, protectionState: "OFF" });
	});

	it("covers every table that has personal columns", () => {
		for (const model of SEALED_COLUMNS_MODELS) {
			const [row] = withSharedLinks([{ table: model, row: { id: "x" } }], []);
			expect(row?.row).toMatchObject(SEALED_COLUMNS[model].cleared);
		}
	});
});
