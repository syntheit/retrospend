import { expect, it } from "vitest";
import {
	type AccountForm,
	rebaseAccountForm,
	settleAccountForm,
} from "./use-account-form";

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
const rebase = (mine: Partial<AccountForm>, now: Partial<AccountForm>) =>
	rebaseAccountForm(
		{ opened, mine: { ...opened, ...mine }, now: { ...opened, ...now } },
		"en-US",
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
	};
	const settle = (mine: Partial<AccountForm>) =>
		settleAccountForm(
			{ opened: blank, mine: { ...card, rateType: null, ...mine }, now: card },
			false,
			"en-US",
		);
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

it("a minimum payment typed in pesos stays in pesos, with the balance", () => {
	const { draft, both } = rebase(
		{ minimum: "50" },
		{ currency: "USD", text: "3", minimum: "1" },
	);
	expect(draft).toMatchObject({
		minimum: "50",
		text: "1000",
		currency: "ARS",
	});
	expect([...both].sort()).toEqual(["balance", "minimum"]);
});
