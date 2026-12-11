import { personaStorageState } from "../constants";
import { SOFIA } from "../fixtures/personas";
import {
	expect,
	type Locator,
	type Page,
	test,
} from "../fixtures/sealed-guard";
import { bannedOutputOn } from "../helpers/banned-output";
import { gotoReady } from "../helpers/navigation";
import { untilSaved } from "../helpers/trpc";

// A balance of zero or below zero on Sofía's Wealth page (ARS home, USD at
// 1,450 ARS). Every write runs on an account the flow adds and removes again,
// so the seeded balances other flows read stay as the seed wrote them.
//
// Seed, in ARS: cash 1,840,000 + 612,000 + 2,350 USD (3,407,500) + 800 USD
// (1,160,000) = 7,019,500; investments 4,200,000. The Assets by group bar
// counts those two groups: 7,019,500 of 11,219,500 is 62.6%, so 63%, and
// 4,200,000 of 11,219,500 is 37.4%, so 37%.
//
// An account at 1,000 ARS moved to -50.25 lowers net worth by 1,050.25. The
// hero shows whole pesos, and the seed sum is whole, so the lower figure
// reads ...x.75 and rounds up: the page shows 1,050 less. The cash group
// then holds 7,019,449.75 of 11,219,449.75 (62.56%, still 63%), and
// investments 4,200,000 (37.44%, still 37%).

test.use({ storageState: personaStorageState(SOFIA.username) });

async function openWealth(page: Page): Promise<void> {
	await gotoReady(page, "/wealth");
	await expect(
		page.locator('[data-ui="v2"][data-page="wealth"]'),
	).toBeVisible();
}

/** Net worth as the hero shows it, in whole pesos. */
async function netWorth(page: Page): Promise<number> {
	const text = (await page.locator("#nw-label + div").textContent()) ?? "";
	return Number(text.replace(/[^\d]/g, ""));
}

async function addAccount(
	page: Page,
	name: string,
	amount: string,
	type?: string,
): Promise<void> {
	await page
		.getByRole("main")
		.getByRole("button", { name: "Add account" })
		.click();
	const add = page.getByRole("dialog", { name: "Add account" });
	await add.getByRole("textbox", { name: "Name" }).fill(name);
	if (type) {
		await add.getByRole("combobox", { name: "Type" }).click();
		await page.getByRole("option", { name: type }).click();
	}
	await add.getByRole("textbox", { name: "Amount" }).fill(amount);
	await untilSaved(page, "wealth.createAsset", () =>
		add.getByRole("button", { name: "Add account" }).click(),
	);
	await expect(add).toBeHidden();
}

async function updateBalance(
	page: Page,
	name: string,
	amount: string,
): Promise<void> {
	await page
		.getByRole("main")
		.getByRole("button", { name, exact: true })
		.click();
	const sheet = page.getByRole("dialog", { name: "Update balance" });
	await sheet.getByRole("textbox", { name: "Amount" }).fill(amount);
	await untilSaved(page, "wealth.updateAssetBalance", () =>
		sheet.getByRole("button", { name: "Update balance" }).click(),
	);
	await expect(sheet).toBeHidden();
}

async function openEdit(page: Page, name: string) {
	await page
		.getByRole("main")
		.getByRole("button", { name: `More actions for ${name}` })
		.click();
	await page.getByRole("menuitem", { name: "Edit account" }).click();
	const edit = page.getByRole("dialog", { name: "Edit account" });
	await expect(edit).toBeVisible();
	return edit;
}

async function removeAccount(page: Page, name: string): Promise<void> {
	const main = page.getByRole("main");
	await main.getByRole("button", { name: `More actions for ${name}` }).click();
	await page.getByRole("menuitem", { name: "Close account" }).click();
	const close = page.getByRole("dialog", { name: `Close ${name}?` });
	await untilSaved(page, "wealth.closeAsset", () =>
		close.getByRole("button", { name: "Close account" }).click(),
	);
	await main.getByRole("button", { name: /Closed accounts/ }).click();
	await main.getByRole("button", { name: `More actions for ${name}` }).click();
	await page.getByRole("menuitem", { name: "Delete permanently" }).click();
	await untilSaved(page, "wealth.deleteAssetPermanently", () =>
		page
			.getByRole("alertdialog")
			.getByRole("button", { name: "Delete permanently" })
			.click(),
	);
	await expect(main.getByText(name)).toHaveCount(0);
}

test("An account at zero opens Edit account with 0, and saving an icon keeps it at zero", async ({
	page,
}) => {
	test.setTimeout(180_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await openWealth(page);
	const main = page.getByRole("main");
	const name = "E2E zero";
	const row = main.getByRole("listitem").filter({ hasText: name });

	await addAccount(page, name, "1000");
	await updateBalance(page, name, "0");
	await expect(row).toContainText("$0");

	const edit = await openEdit(page, name);
	await expect(edit.getByRole("textbox", { name: "Amount" })).toHaveValue("0");
	await edit.getByRole("button", { name: "Icon Default" }).click();
	await page.getByRole("option", { name: /Wallet/ }).click();
	await expect(page.getByText(/above zero/)).toHaveCount(0);
	await untilSaved(page, "wealth.updateAsset", () =>
		edit.getByRole("button", { name: "Save" }).click(),
	);
	await expect(edit).toBeHidden();
	await expect(row).toContainText("$0");
	await expect(page.getByText(/above zero/)).toHaveCount(0);
	expect(await bannedOutputOn(page), "banned output").toEqual([]);

	await removeAccount(page, name);
});

test("An overdrawn cash account shows below zero, leaves the shares alone, and an emptied field is refused", async ({
	page,
}) => {
	test.setTimeout(180_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await openWealth(page);
	const main = page.getByRole("main");
	const name = "E2E overdraft";
	const row = main.getByRole("listitem").filter({ hasText: name });

	await addAccount(page, name, "1000");
	await expect(row).toContainText("$1,000");
	const before = await netWorth(page);

	await updateBalance(page, name, "-50.25");
	await expect(row).toContainText(/[-−]\$50\.25/);
	await expect.poll(() => netWorth(page)).toBe(before - 1050);

	// Assets by group: only the two groups above zero, shares of their sum.
	const cash = main
		.getByRole("listitem")
		.filter({ hasText: /Cash and bank.*63%/ });
	const invest = main
		.getByRole("listitem")
		.filter({ hasText: /Investments.*37%/ });
	await expect(cash).toHaveCount(1);
	await expect(invest).toHaveCount(1);
	await expect(invest).toContainText("$4,200,000");

	// An emptied balance on edit is an error, not a zero and not a silent no-op.
	const edit = await openEdit(page, name);
	const amount = edit.getByRole("textbox", { name: "Amount" });
	await expect(amount).toHaveValue("-50.25");
	await amount.fill("");
	await edit.getByRole("button", { name: "Save" }).click();
	await expect(edit.getByText("Enter an amount")).toBeVisible();
	await expect(edit).toBeVisible();

	// Switching to a liability drops the minus: what is owed is typed positive.
	await amount.fill("-50.25");
	await edit.getByRole("combobox", { name: "Type" }).click();
	await page.getByRole("option", { name: "Credit card" }).click();
	await expect(amount).toHaveValue("50.25");
	await edit.getByRole("button", { name: "Cancel" }).click();
	await expect(edit).toBeHidden();
	await expect(row).toContainText(/[-−]\$50\.25/);
	expect(await bannedOutputOn(page), "banned output").toEqual([]);

	await removeAccount(page, name);
});

test("A liability accepts zero and refuses below zero", async ({ page }) => {
	test.setTimeout(180_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await openWealth(page);
	const main = page.getByRole("main");
	const name = "E2E card";
	const row = main.getByRole("listitem").filter({ hasText: name });

	await addAccount(page, name, "0", "Credit card");
	await expect(row).toBeVisible();
	await expect(page.getByText(/above zero/)).toHaveCount(0);

	const edit = await openEdit(page, name);
	await expect(edit.getByRole("textbox", { name: "Amount" })).toHaveValue("0");
	await expect(edit.getByText(/above zero/)).toHaveCount(0);

	// Below zero is refused with its own words, and the sheet stays open.
	await edit.getByRole("textbox", { name: "Amount" }).fill("-5");
	await edit.getByRole("button", { name: "Save" }).click();
	await expect(edit.getByText("Enter zero or more")).toBeVisible();
	await expect(edit).toBeVisible();
	await edit.getByRole("button", { name: "Cancel" }).click();
	await expect(edit).toBeHidden();

	await removeAccount(page, name);
});

test("Update balance refuses an empty field and takes zero and below zero", async ({
	page,
}) => {
	test.setTimeout(180_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await openWealth(page);
	const main = page.getByRole("main");
	const name = "E2E update";
	const row = main.getByRole("listitem").filter({ hasText: name });

	await addAccount(page, name, "1000");
	const open = async () => {
		await main.getByRole("button", { name, exact: true }).click();
		const sheet = page.getByRole("dialog", { name: "Update balance" });
		await expect(sheet).toBeVisible();
		return sheet;
	};
	const save = (sheet: Locator) =>
		untilSaved(page, "wealth.updateAssetBalance", () =>
			sheet.getByRole("button", { name: "Update balance" }).click(),
		);

	// An emptied field is an error, and the sheet stays open.
	const empty = await open();
	const amount = empty.getByRole("textbox", { name: "Amount" });
	await amount.fill("");
	await empty.getByRole("button", { name: "Update balance" }).click();
	await expect(empty.getByText("Enter an amount")).toBeVisible();
	await expect(empty).toBeVisible();

	// Zero: no error once the field is left, then it saves.
	await amount.fill("0");
	await amount.press("Tab");
	await expect(empty.getByRole("alert")).toHaveCount(0);
	await expect(page.getByText(/above zero/)).toHaveCount(0);
	await save(empty);
	await expect(empty).toBeHidden();
	await expect(row).toContainText("$0");

	// Below zero on a cash account: the same.
	const below = await open();
	const field = below.getByRole("textbox", { name: "Amount" });
	await expect(field).toHaveValue("0");
	await field.fill("-50.25");
	await field.press("Tab");
	await expect(below.getByRole("alert")).toHaveCount(0);
	await expect(page.getByText(/above zero/)).toHaveCount(0);
	await save(below);
	await expect(below).toBeHidden();
	await expect(row).toContainText(/[-−]\$50\.25/);

	await removeAccount(page, name);
});
