import { rebaseEdit } from "@retrospend/domain/edit-rebase";
import { expect, it } from "vitest";
import { RECURRING } from "./use-recurring-form";

const opened = {
	name: "Rent",
	amount: 250_000,
	currency: "ARS",
	text: "250,000",
	categoryId: "home",
	frequency: "MONTHLY" as const,
	nextDueDate: new Date("2026-12-01T03:00:00Z"),
	paymentSource: "",
	autoPay: true,
};

it("a new name leaves the amount and the due date another device saved", () => {
	const later = new Date("2027-01-01T03:00:00Z");
	const { draft, both } = rebaseEdit(
		RECURRING,
		{
			opened,
			mine: { ...opened, name: "Rent, Palermo" },
			now: { ...opened, amount: 300_000, text: "300,000", nextDueDate: later },
		},
		[],
	);
	expect(draft).toMatchObject({
		name: "Rent, Palermo",
		amount: 300_000,
		text: "300,000",
		nextDueDate: later,
	});
	expect(both).toEqual([]);
});

it("an amount both changed is named", () => {
	const { draft, both } = rebaseEdit(
		RECURRING,
		{
			opened,
			mine: { ...opened, amount: 280_000, text: "280,000" },
			now: { ...opened, amount: 300_000, text: "300,000" },
		},
		[],
	);
	expect(draft.amount).toBe(280_000);
	expect(both).toEqual(["amount"]);
});
