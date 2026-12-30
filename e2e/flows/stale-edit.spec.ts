import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/sealed-guard";
import { gotoReady } from "../helpers/navigation";
import { callsOf, untilSaved } from "../helpers/trpc";
import { V2_VIEWER_SESSION } from "./viewer";

// A row that another device changes while its edit is open, over the real
// server: what the person did not touch stays as that device left it, what
// both changed is said before anything is written. The other device is the API.
// Each test makes its own rows, deleted after it, so no figure of another flow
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

/**
 * The rows of these tests end in "stale" or "again". A try that failed leaves
 * its own, and the retry would find them beside the new ones.
 */
test.afterEach(async ({ page }) => {
	// Nothing was opened, so nothing was made.
	if (page.url() === "about:blank") return;
	const own = / (stale|again)$/;
	const { items } = await api(page, "GET", "/expenses?limit=50");
	for (const { id, title } of items)
		if (own.test(title)) await api(page, "DELETE", `/expenses/${id}`);
	const { accounts } = await api(page, "GET", "/accounts");
	for (const { id, name } of accounts)
		if (own.test(name)) await api(page, "POST", `/accounts/${id}/delete`, {});
});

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
	test.setTimeout(180_000);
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
		"This expense changed since you opened it, so its details were updated.",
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
	const PREVIEW = callsOf("entry.expense.update.preview");
	await page.route(PREVIEW, async (route) => {
		// The read that brings the 25 may travel with a dry run over the old row,
		// and has to get through.
		if (!callsOf("entry.expense.get").test(route.request().url())) await held;
		await route.continue();
	});
	await save.click();
	await expect(edit.getByRole("status")).toContainText(
		/^Saving replaces what changed since you opened it: .*25/,
	);
	const submit = edit.locator("[data-sheet-submit]");
	await expect(submit).toHaveAttribute("aria-busy", "true");
	answer();
	await expect(submit).not.toHaveAttribute("aria-busy", "true");
	await page.unroute(PREVIEW);
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect((await api(page, "GET", path)).amount.minor).toBe(3000);

	// The answer is lost and the network with it: nothing else is sent until the
	// expense was read. 40 is typed meanwhile, over the 35 that was saved.
	const SAVE = callsOf("entry.expense.update.save");
	const READ = callsOf("entry.expense.get");
	const lose = (isStored: boolean) =>
		page.route(SAVE, async (route) => {
			if (isStored) await route.fetch();
			await route.abort();
		});
	await open("Newsstand stale");
	await previewed(page, () => amount.fill("35"));
	await lose(true);
	await page.route(READ, (route) => route.abort());
	await save.click();
	await expect(edit.getByRole("status")).toHaveText(
		"Couldn't tell if this was saved, and checking needs a connection.",
	);
	await amount.fill("40");
	await save.click();
	await expect(edit.getByRole("status")).toContainText("Couldn't tell");
	expect((await api(page, "GET", path)).amount.minor).toBe(3500);
	await page.unroute(SAVE);
	await page.unroute(READ);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(edit.getByRole("status")).toContainText(
		/^Saving replaces what changed since you opened it: .*35/,
	);
	await expect(amount).toHaveValue("40");
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect((await api(page, "GET", path)).amount.minor).toBe(4000);

	// 50 is saved unheard and 40 typed again; the note another device writes
	// meanwhile was never touched here.
	await open("Newsstand stale");
	await previewed(page, () => amount.fill("50"));
	await lose(true);
	await page.route(READ, (route) => route.abort());
	await save.click();
	await expect(edit.getByRole("status")).toContainText("Couldn't tell");
	await amount.fill("40");
	await api(page, "PUT", path, {
		...fields,
		title: "Newsstand stale",
		amount: "50",
		description: "from Ana",
	});
	await page.unroute(SAVE);
	await page.unroute(READ);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(edit.getByRole("status")).toHaveText(
		/^Saving replaces what changed since you opened it: \S*50\.00\.$/,
	);
	await expect(amount).toHaveValue("40");
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect(await api(page, "GET", path)).toMatchObject({
		amount: { minor: 4000 },
		description: "from Ana",
	});

	// It can be read at once, and is there: saved, with no Undo to offer.
	await open("Newsstand stale");
	await previewed(page, () => title.fill("Kiosk again"));
	await lose(true);
	await save.click();
	await expect(edit).toBeHidden();
	await expect(page.getByText("Saved Kiosk again")).toBeVisible();
	await expect(page.getByRole("button", { name: "Undo" })).toBeHidden();
	await page.unroute(SAVE);

	// It is as it was: the form goes on.
	await open("Kiosk again");
	await previewed(page, () => amount.fill("45"));
	await lose(false);
	await save.click();
	await page.unroute(SAVE);
	// An old row may only be early: it is read three times, over 7 seconds.
	await expect(edit.getByRole("status")).toContainText("Couldn't tell");
	await expect(edit.getByText("Couldn't save")).toBeVisible({
		timeout: 20_000,
	});
	await expect(edit.getByRole("status")).toBeHidden();
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect(await api(page, "GET", path)).toMatchObject({
		title: "Kiosk again",
		amount: { minor: 4500, currency: "ARS" },
	});

	// 70 is lost and lands only after the last read, with the 45 typed again.
	await open("Kiosk again");
	await previewed(page, () => amount.fill("70"));
	await lose(false);
	await save.click();
	await page.unroute(SAVE);
	await expect(edit.getByText("Couldn't save")).toBeVisible({
		timeout: 20_000,
	});
	await previewed(page, () => amount.fill("45"));
	await api(page, "PUT", path, {
		...fields,
		title: "Kiosk again",
		amount: "70",
	});
	await save.click();
	await expect(edit.getByRole("status")).toHaveText(
		/^Saving replaces what changed since you opened it: \S*70\.00\.$/,
	);
	await expect(amount).toHaveValue("45");
	await untilSaved(page, "entry.expense.update.save", () => save.click());
	expect((await api(page, "GET", path)).amount.minor).toBe(4500);

	// Deleted on another device while nobody answers: the save failed.
	await open("Kiosk again");
	await previewed(page, () => amount.fill("60"));
	await lose(false);
	await api(page, "DELETE", path);
	await save.click();
	await expect(edit.getByRole("status")).toContainText("Couldn't tell");
	await expect(edit.getByText("Couldn't save")).toBeVisible({
		timeout: 20_000,
	});
});

test("Account: a new name leaves the balance a transfer moved", async ({
	page,
}) => {
	test.setTimeout(180_000);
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
		"This account changed since you opened it, so its details were updated.",
	);
	await expect(edit.getByRole("switch", { name: "Liquid" })).not.toBeChecked();
	await untilSaved(page, "wealth.updateAsset", () => save.click());
	expect(await read()).toMatchObject({
		name: "Purse stale",
		isLiquid: false,
		balance: { minor: 69_975 },
	});

	// While the account is read again the sheet can be closed.
	await gotoReady(page, "/wealth");
	await open("Purse stale");
	await name.fill("Never stale");
	const EDIT = callsOf("wealth.updateAsset");
	const ROW = callsOf("wealth.accounts.row");
	await page.route(EDIT, (route) => route.abort());
	let reads = 0;
	await page.route(ROW, () => {
		reads += 1;
	});
	await save.click();
	await expect(edit.getByRole("status")).toContainText("checking now");
	// One that hangs is given up after 10 seconds, and the next is a new request.
	await expect(edit.getByRole("status")).toContainText("needs a connection", {
		timeout: 15_000,
	});
	expect(reads).toBe(1);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	await expect(edit.getByRole("status")).toContainText("checking now");
	await expect.poll(() => reads).toBe(2);
	await edit.getByRole("button", { name: "Cancel" }).click();
	await expect(edit).toBeHidden();
	await page.unroute(EDIT);
	await page.unroute(ROW);

	// Update balance over a transfer the page did not see: its Undo puts back
	// what the update found (699.75 - 100), not what the page showed.
	await gotoReady(page, "/wealth");
	await api(page, "POST", "/transfers", {
		fromAccountId: cash,
		toAccountId: bank,
		fromAmount: "100",
	});
	await main.getByText("Purse stale").first().click();
	const update = page.getByRole("dialog", { name: "Update balance" });
	await update.getByRole("textbox").first().fill("1500");
	await untilSaved(page, "wealth.updateAssetBalance", () =>
		update.locator("[data-sheet-submit]").click(),
	);
	await untilSaved(page, "wealth.accounts.revertBalanceUpdate.save", () =>
		page.getByRole("button", { name: "Undo" }).click(),
	);
	expect((await read()).balance.minor).toBe(59_975);

	// 500 is added and nobody answers; the 5000 typed since is an edit of it.
	await gotoReady(page, "/wealth");
	await page.getByRole("button", { name: "Add account" }).click();
	const adding = page.getByRole("dialog", { name: "Add account" });
	await adding.getByRole("textbox", { name: "Name" }).fill("Jar stale");
	await adding.getByRole("textbox", { name: "Amount" }).fill("500");
	await page.route(callsOf("wealth.createAsset"), async (route) => {
		await route.fetch();
		await page.route(ROW, (r) => r.abort());
		await route.abort();
	});
	await adding.locator("[data-sheet-submit]").click();
	await expect(adding.getByRole("status")).toContainText("Couldn't tell");
	await adding.getByRole("textbox", { name: "Amount" }).fill("5000");
	await page.unroute(ROW);
	await adding.locator("[data-sheet-submit]").click();
	await expect(edit.getByRole("status")).toContainText(
		/^Saving replaces what changed since you opened it: .*500/,
	);
	await untilSaved(page, "wealth.updateAsset", () => save.click());
	const { accounts } = await api(page, "GET", "/accounts");
	const jars = accounts.filter((a: { name: string }) => a.name === "Jar stale");
	expect(jars).toMatchObject([{ balance: { minor: 500_000 } }]);
});

test("Expense: a new one nobody answered is looked for, and what was typed since is an edit of it", async ({
	page,
}) => {
	test.setTimeout(180_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, "/activity");
	await page.keyboard.press("n");
	const sheet = page.getByRole("dialog", { name: "New expense" });
	const amount = sheet.getByRole("textbox", { name: "Amount" });
	await amount.fill("30");
	await sheet.getByRole("textbox", { name: "Title" }).fill("Fern stale");
	await sheet
		.getByRole("group", { name: "Category" })
		.getByRole("button", { name: "Cafe" })
		.click();
	const CREATE = callsOf("entry.expense.create.save");
	const READ = callsOf("entry.expense.get");
	await page.route(CREATE, async (route) => {
		await route.fetch();
		await route.abort();
	});
	await page.route(READ, (route) => route.abort());
	await sheet.getByRole("button", { name: "Add expense", exact: true }).click();
	await expect(sheet.getByRole("status")).toContainText("Couldn't tell");
	await amount.fill("40");
	await page.unroute(CREATE);
	await page.unroute(READ);
	await page.evaluate(() => window.dispatchEvent(new Event("online")));
	// The 30 is there: the sheet edits it, and says what the 40 replaces.
	const edit = page.getByRole("dialog", { name: "Edit expense" });
	await expect(edit.getByRole("status")).toContainText(
		/^Saving replaces what changed since you opened it: .*30/,
	);
	await untilSaved(page, "entry.expense.update.save", () =>
		edit.getByRole("button", { name: "Save", exact: true }).click(),
	);
	await expect(edit).toBeHidden();
	const { items } = await api(page, "GET", "/expenses?limit=50");
	const ferns = items.filter(
		(e: { title: string }) => e.title === "Fern stale",
	);
	expect(ferns).toMatchObject([{ amount: { minor: 4000, currency: "ARS" } }]);
});
