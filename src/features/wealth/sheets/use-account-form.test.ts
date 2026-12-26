import { rebaseEdit } from "@retrospend/domain/edit-rebase";
import { savedState } from "@retrospend/domain/save-outcome";
import { expect, it } from "vitest";
import { type AccountForm, accountMerge } from "./use-account-form";

const opened: AccountForm = {
	name: "Cash",
	type: "CASH",
	currency: "ARS",
	text: "1000",
	liquid: true,
	rateType: null,
	apr: "",
	minimum: "",
	due: "",
	icon: { icon: null, file: null },
};
const rebase = (
	mine: Partial<AccountForm>,
	now: Partial<AccountForm>,
	{ from = {}, isNew = false }: { from?: object; isNew?: boolean } = {},
) =>
	rebaseEdit(
		accountMerge("en-US", isNew),
		{
			opened: { ...opened, ...from },
			mine: { ...opened, ...from, ...mine },
			now: { ...opened, ...from, ...now },
		},
		[],
	);

it("a new name goes beside the balance a transfer left and an icon picked elsewhere", () => {
	const icon = {
		icon: { kind: "GLYPH", value: "wallet" },
		file: null,
	} as const;
	const { draft, both } = rebase({ name: "Wallet" }, { text: "699.75", icon });
	expect(draft).toMatchObject({ name: "Wallet", text: "699.75", icon });
	expect(both).toEqual([]);
});

it("a balance written another way is not one the person typed; one they typed is named beside the new one", () => {
	expect(rebase({ text: "1,000.00" }, { text: "699.75" }).draft.text).toBe(
		"699.75",
	);
	const { draft, both } = rebase({ text: "1200" }, { text: "699.75" });
	expect(draft.text).toBe("1200");
	expect(both).toEqual(["balance"]);
});

it("a balance typed in pesos stays in pesos, with their rate type", () => {
	const { draft } = rebase(
		{ text: "1200" },
		{ currency: "USD", text: "1", rateType: "blue" },
	);
	expect(draft).toMatchObject({
		text: "1200",
		currency: "ARS",
		rateType: null,
	});
});

it("a new debt that is there after all: what was corrected since is open over it", () => {
	const blank = { ...opened, name: "", text: "" };
	const card = {
		...opened,
		name: "Card",
		type: "LIABILITY_CREDIT_CARD" as const,
		text: "500",
		minimum: "50",
		rateType: "blue",
		liquid: false,
	};
	const settle = (mine: Partial<AccountForm>) => {
		const merge = accountMerge("en-US", true);
		// Liquid was switched before the type was picked; a debt stores it off.
		const forms = {
			opened: blank,
			mine: { ...card, liquid: true, rateType: null, ...mine },
			now: card,
		};
		return {
			kind: savedState(merge, forms, ["liquid"], false),
			...rebaseEdit(merge, forms, ["liquid"]),
		};
	};
	expect(settle({ text: "500.00" }).kind).toBe("saved");
	expect(settle({ text: "5000" })).toMatchObject({
		kind: "moved",
		draft: { text: "5000", rateType: "blue" },
	});
	expect(settle({ minimum: "80" })).toMatchObject({
		kind: "moved",
		draft: { text: "500", minimum: "80" },
	});
});

it("a minimum payment stays in pesos on a new debt; an edit does not send one, so it names none", () => {
	const from = { type: "LIABILITY_CREDIT_CARD" as const, minimum: "50,000" };
	const now = { currency: "USD", text: "3", minimum: "35" };
	const added = rebase({ minimum: "60,000" }, now, { from, isNew: true });
	expect(added.draft).toMatchObject({ minimum: "60,000", currency: "ARS" });
	expect([...added.both].sort()).toEqual(["balance", "minimum"]);
	const edited = rebase({ text: "1200" }, now, { from });
	expect(edited.draft).toMatchObject({ text: "1200", currency: "ARS" });
	expect(edited.both).toEqual(["balance"]);
});
