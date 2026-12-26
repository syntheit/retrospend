import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/sealed-guard";
import { gotoReady } from "../helpers/navigation";
import { untilSaved } from "../helpers/trpc";
import { V2_VIEWER_SESSION } from "./viewer";

// A row that another device changes while its edit is open, over the real
// server: what the person did not touch stays as that device left it, what
// both changed is said before anything is written. The other device is the API.
// Each test makes its own rows and deletes them, so no figure of another flow
// moves.

test.use({ storageState: V2_VIEWER_SESSION });

/** Another device of the same person, over API v1. */
async function api(page: Page, method: string, path: string, data?: object) {
	const res = await page.request.fetch(`/api/v1${path}`, {
		method,
		data,
		headers: {
			Origin: new URL(page.url()).origin,
			"Idempotency-Key": crypto.randomUUID(),
		},
	});
	expect(res.ok(), `${method} ${path} answered ${res.status()}`).toBe(true);
	return res.json();
}

/** Waits for the dry run of what `action` typed: the one Save was pressed on. */
async function previewed(page: Page, action: () => Promise<void>) {
	const answered = page.waitForResponse((r) =>
		r.url().includes("entry.expense.update.preview"),
	);
	await action();
	const response = await answered;
	// A streamed answer may never report its end (helpers/trpc.ts).
	await Promise.race([response.finished(), page.waitForTimeout(2_000)]);
}

test("Expense: a title saved from an open edit leaves the amount another device changed", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, "/activity");
	const { items } = await api(page, "GET", "/categories?limit=50");
	const categoryId = items.find(
		(c: { kind: string }) => c.kind !== "income",
	).id;
	const today = await page.evaluate(() =>
		new Date().toLocaleDateString("en-CA"),
	);
	const fields = {
		title: "Kiosk stale",
		amount: "10",
		currency: "ARS",
		date: today,
		categoryId,
	};
	const { expense } = await api(page, "POST", "/expenses", fields);
	const path = `/expenses/${expense.id}`;
	const edit = page.getByRole("dialog", { name: "Edit expense" });
	const amount = edit.getByRole("textbox", { name: "Amount" });
	const title = edit.getByRole("textbox", { name: "Title" });
	const save = edit.getByRole("button", { name: "Save", exact: true });
	const open = async (name: string) => {
		await gotoReady(page, "/activity");
		await page.getByRole("main").getByText(name).first().click();
		await page
			.getByRole("complementary", { name })
			.getByRole("button", { name: "Edit", exact: true })
			.click();
		await expect(edit).toBeVisible();
	};

	await open("Kiosk stale");
	await expect(amount).toHaveValue("10");
	await previewed(page, () => title.fill("Newsstand stale"));
	await api(page, "PUT", path, { ...fields, amount: "20" });
	await save.click();
	// Nothing is written: the 20 is in the form, and the person is told.
	await expect(edit.getByRole("status")).toHaveText(
		"This expense changed elsewhere, so its details were updated.",
	);
	await expect(amount).toHaveValue("20");
	await expect(title).toHaveValue("Newsstand stale");
	expect((await api(page, "GET", path)).title).toBe("Kiosk stale");
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	await expect(edit).toBeHidden();
	expect(await api(page, "GET", path)).toMatchObject({
		title: "Newsstand stale",
		amount: { minor: 2000, currency: "ARS" },
	});

	// Both change the amount: the other value is named, then replaced.
	await open("Newsstand stale");
	await previewed(page, () => amount.fill("30"));
	await api(page, "PUT", path, {
		...fields,
		title: "Newsstand stale",
		amount: "25",
	});
	// Until the dry run over the 25 is on the screen there is nothing to save.
	let answer = () => {};
	const held = new Promise<void>((done) => {
		answer = done;
	});
	const PREVIEW = "**/api/trpc/entry.expense.update.preview**";
	await page.route(PREVIEW, async (route) => {
		await held;
		await route.continue();
	});
	await save.click();
	await expect(edit.getByRole("status")).toContainText(
		/^Saving replaces what changed elsewhere: .*25/,
	);
	const submit = edit.locator("[data-sheet-submit]");
	await expect(submit).toHaveAttribute("aria-busy", "true");
	answer();
	await expect(submit).not.toHaveAttribute("aria-busy", "true");
	await page.unroute(PREVIEW);
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect((await api(page, "GET", path)).amount.minor).toBe(3000);

	// A save whose answer is lost went through: the edit ends in its own toast.
	await open("Newsstand stale");
	await previewed(page, () => title.fill("Kiosk again"));
	await page.route("**/api/trpc/entry.expense.update.save**", async (route) => {
		await route.fetch();
		await route.abort();
	});
	await save.click();
	await expect(edit.getByText("Couldn't save")).toBeVisible();
	await page.unroute("**/api/trpc/entry.expense.update.save**");
	await save.click();
	await expect(edit).toBeHidden();
	await expect(page.getByText("Saved Kiosk again")).toBeVisible();
	await untilSaved(page, "entry.expense.update.save", () =>
		page.getByRole("button", { name: "Undo" }).click(),
	);
	expect(await api(page, "GET", path)).toMatchObject({
		title: "Newsstand stale",
		amount: { minor: 3000 },
	});
	await api(page, "DELETE", path);
});

test("Account: a new name leaves the balance a transfer moved", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, "/wealth");
	const add = async (name: string, balance: string) =>
		(
			await api(page, "POST", "/accounts", {
				name,
				type: "CASH",
				currency: "ARS",
				balance,
				isLiquid: true,
			})
		).result.id as string;
	const cash = await add("Cash stale", "1000");
	const bank = await add("Bank stale", "0");
	const read = () => api(page, "GET", `/accounts/${cash}`);

	await gotoReady(page, "/wealth");
	const main = page.getByRole("main");
	const edit = page.getByRole("dialog", { name: "Edit account" });
	const name = edit.getByRole("textbox", { name: "Name" });
	const save = edit.getByRole("button", { name: "Save", exact: true });
	const open = async (label: string) => {
		await main.getByText(label).first().click({ button: "right" });
		await page.getByRole("menuitem", { name: "Edit" }).click();
		await expect(edit).toBeVisible();
	};
	await open("Cash stale");
	await name.fill("Wallet stale");
	await api(page, "POST", "/transfers", {
		fromAccountId: cash,
		toAccountId: bank,
		fromAmount: "300.25",
	});
	await untilSaved(page, "wealth.updateAsset", () => save.click());
	// 1000 - 300.25.
	expect(await read()).toMatchObject({
		name: "Wallet stale",
		balance: { minor: 69_975, currency: "ARS" },
	});

	// A setting changed elsewhere: the form takes it in before it saves.
	await gotoReady(page, "/wealth");
	await open("Wallet stale");
	await name.fill("Purse stale");
	await api(page, "PUT", `/accounts/${cash}`, {
		type: "CASH",
		currency: "ARS",
		isLiquid: false,
	});
	await save.click();
	await expect(edit.getByRole("status")).toHaveText(
		"This account changed elsewhere, so its details were updated.",
	);
	await expect(edit.getByRole("switch", { name: "Liquid" })).not.toBeChecked();
	await untilSaved(page, "wealth.updateAsset", () => save.click());
	expect(await read()).toMatchObject({
		name: "Purse stale",
		isLiquid: false,
		balance: { minor: 69_975 },
	});
	for (const id of [cash, bank])
		await api(page, "POST", `/accounts/${id}/delete`, {});
});
