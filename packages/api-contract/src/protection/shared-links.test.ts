import { describe, expect, it } from "vitest";
import { SEALED_COLUMNS, SEALED_COLUMNS_MODELS } from "./inventory";
import { sharedLinkOf, withSharedLinks } from "./shared-links";

const share = {
	id: "s1",
	transactionId: "t1",
	shareAmount: "12.5",
	categoryId: "c1",
	categorySource: "USER",
};

describe("P53: the person's links from shared costs", () => {
	it("P53: come off a row and go back on it unchanged", () => {
		const link = sharedLinkOf("SplitParticipant", share);
		expect(link).toEqual({
			table: "SplitParticipant",
			row: { id: "s1", categoryId: "c1", categorySource: "USER" },
		});
		const bare = { ...share, categoryId: null, categorySource: null };
		expect(
			withSharedLinks(
				[{ table: "SplitParticipant", id: "s1", row: bare }],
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

	it("a row without a link gets the empty values, and a link goes on its own row only", () => {
		const [first, other] = withSharedLinks(
			[
				{ table: "ProjectParticipant", row: { id: "a" } },
				{ table: "Settlement", row: { id: "b" } },
			],
			[
				{ table: "ProjectParticipant", row: { id: "b", budgetEnvelopeId: "e" } },
				{ table: "Settlement", row: { id: "gone", forgiveEnvelopeId: "e" } },
			],
		);
		expect(first?.row).toEqual({ id: "a", budgetEnvelopeId: null });
		expect(other?.row).toEqual({ id: "b", forgiveEnvelopeId: null });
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
		expect(row?.row).toEqual({ ...income, protectionState: "OFF" });
	});

	it("covers every table that has personal columns", () => {
		for (const model of SEALED_COLUMNS_MODELS) {
			const [row] = withSharedLinks([{ table: model, row: { id: "x" } }], []);
			expect(row?.row).toMatchObject(SEALED_COLUMNS[model].cleared);
		}
	});
});
