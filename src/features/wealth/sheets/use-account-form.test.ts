import { expect, it } from "vitest";
import { type AccountForm, rebaseAccountForm } from "./use-account-form";

const opened: AccountForm = {
	name: "Cash",
	type: "CASH",
	currency: "ARS",
	text: "1000",
	liquid: true,
	rateType: null,
	apr: "",
	icon: { icon: null, file: null },
};
const rebase = (mine: Partial<AccountForm>, now: Partial<AccountForm>) =>
	rebaseAccountForm({
		opened,
		mine: { ...opened, ...mine },
		now: { ...opened, ...now },
		locale: "en-US",
	});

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
