import { Pool } from "pg";
import { E2E_DATABASE_URL, personaStorageState } from "../constants";
import { MARTIN, SOFIA } from "../fixtures/personas";
import {
	expect,
	type Locator,
	type Page,
	type Request,
	test,
} from "../fixtures/sealed-guard";
import { bannedOutputOn } from "../helpers/banned-output";
import { gotoReady } from "../helpers/navigation";
import { untilSaved } from "../helpers/trpc";
import { trpcMutation, trpcQuery } from "./entry-audit";

// The answer of a money save is lost on its way back, over the real server:
// the write is done and the page hears nothing. Of what is then pressed in
// the same opening one write is stored, the first, and the sheet ends on it
// with its words and its Undo (src/lib/use-sent-write.ts). Every test takes
// back what it saved.
//
// The seed has no book, so the budget tests set one up for Martín and remove
// it, as budget.spec.ts does. His home is ARS.

const DESKTOP = { width: 1440, height: 900 };

/** Every tRPC request that calls `procedure`, alone or in a batch. */
const callsOf = (procedure: string) =>
	new RegExp(`/api/trpc/([^?]*,)?${procedure.replaceAll(".", "\\.")}(,|\\?|$)`);

/** The question what became of a lost write. */
const ASK = callsOf("writes.ask");

/** The server does the write and its answer never arrives. Counts what reached the server. */
async function loseAnswers(page: Page, procedure: string) {
	const sent = { count: 0 };
	await page.route(callsOf(procedure), async (route) => {
		sent.count += 1;
		const answer = await route.fetch();
		expect(answer.ok(), `${procedure} answered ${answer.status()}`).toBe(true);
		await route.abort();
	});
	return sent;
}

const toast = (page: Page, text: string | RegExp) =>
	page.locator("[data-sonner-toast]").filter({ hasText: text });

const EARLIER = "What you changed after that wasn't saved.";
const WAITING =
	"Couldn't tell if this was saved, and checking needs a connection.";

/** The sheet cannot tell how its save ended and says so right over the button, however far it is scrolled. */
async function expectWaiting(sheet: Locator): Promise<void> {
	const note = sheet.getByRole("status");
	await expect(note).toHaveText(WAITING);
	const noteBox = await note.boundingBox();
	const button = await sheet.locator("[data-sheet-submit]").boundingBox();
	const gap = (button?.y ?? 0) - (noteBox?.y ?? 0) - (noteBox?.height ?? 0);
	expect(gap).toBeGreaterThan(0);
	expect(gap).toBeLessThan(48);
}

/** Presses the toast's Undo and waits for the inverse write. */
const undo = (page: Page, said: Locator, procedure: string) =>
	untilSaved(page, procedure, () =>
		said.getByRole("button", { name: "Undo" }).click(),
	);

/** What only the tables can say: how many rows a save left. */
async function sql<T>(text: string, values: unknown[]): Promise<T[]> {
	const pool = new Pool({ connectionString: E2E_DATABASE_URL });
	try {
		return (await pool.query(text, values)).rows as T[];
	} finally {
		await pool.end();
	}
}

test.describe("Budget", () => {
	test.use({ storageState: personaStorageState(MARTIN.username) });

	/** Martín's book, its starting money and his accounts: the seed gives him none. */
	async function removeMartinsBook(): Promise<void> {
		await sql(`DELETE FROM "budget_book" WHERE "createdById" = $1`, [
			MARTIN.id,
		]);
		await sql(
			`DELETE FROM "expense" WHERE "userId" = $1 AND "entryKind" = 'STARTING_BALANCE'`,
			[MARTIN.id],
		);
		await sql(`DELETE FROM "asset_account" WHERE "userId" = $1`, [MARTIN.id]);
	}
	test.beforeEach(removeMartinsBook);
	test.afterEach(removeMartinsBook);

	async function openBudget(page: Page): Promise<void> {
		await gotoReady(page, "/budget");
		await expect(
			page.locator('[data-ui="v2"][data-page="budget"]'),
		).toBeVisible();
		await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
	}

	/** A book with one envelope beside the default, Groceries, that has no limit; Flex starts with ARS 100,000. */
	async function startBook(page: Page, style: "LIMITS" | "FLEX") {
		await page.setViewportSize(DESKTOP);
		await gotoReady(page, "/budget");
		await trpcMutation(page, "envelope.setup", {
			style,
			currency: "ARS",
			// A Limits budget does not ask for money now.
			...(style === "LIMITS" ? {} : { startingMoneyMinor: 10_000_000 }),
			groups: [{ key: "spending", name: "Spending", role: "SPENDING" }],
			envelopes: [
				{
					key: "food",
					name: "Groceries",
					groupKey: "spending",
					kind: "MONTHLY",
				},
				{
					key: "rest",
					name: "Everything else",
					groupKey: "spending",
					kind: "MONTHLY",
					isDefault: true,
				},
			],
		});
	}

	interface Month {
		toAssign: { amount: { minor: number } };
		groups: { envelopes: { name: string; assigned: { minor: number } }[] }[];
	}
	const month = (page: Page) => trpcQuery<Month>(page, "envelope.getMonth", {});
	/** The limit of Groceries this month, by the server. */
	const limitOf = async (page: Page) =>
		(await month(page)).groups
			.flatMap((g) => g.envelopes)
			.find((e) => e.name === "Groceries")?.assigned.minor;
	/** The amounts funded this month, one row for each limit that was stored. */
	const limitsStored = async () =>
		(
			await sql<{ amount: string }>(
				`SELECT m."amount" FROM "budget_movement" m JOIN "budget_book" b ON b.id = m."bookId" WHERE b."createdById" = $1 AND m."kind" = 'PLAN_FUND'`,
				[MARTIN.id],
			)
		).map((row) => Number(row.amount));

	/** Set a limit for Groceries, opened from its row, with `amount` typed and its dry run answered. */
	async function openLimit(page: Page, amount: string) {
		await openBudget(page);
		await page
			.getByRole("main")
			.locator("tr", { hasText: "Groceries" })
			.getByRole("button", { name: "Set a limit" })
			.click();
		const sheet = page.getByRole("dialog", { name: "Set a limit" });
		await sheet.getByRole("textbox", { name: "Amount" }).fill(amount);
		const save = sheet.getByRole("button", { name: "Set limit" });
		await expect(save).toBeEnabled({ timeout: 15_000 });
		return { sheet, save };
	}

	/** The one limit that is stored is 500, on the screen too; Undo leaves none. */
	async function expect500ThenUndo(page: Page, said: Locator) {
		const row = page
			.getByRole("main")
			.locator("tr[data-envelope]", { hasText: "Groceries" });
		// The row's cells are name, limit, spent, left.
		const limit = row.locator("td").nth(1).locator('[data-slot="money"]');
		const setLimit = row.getByRole("button", { name: "Set a limit" });
		// The toast stays while the pointer is on it.
		await said.hover();
		expect(await limitsStored()).toEqual([500]);
		expect(await limitOf(page)).toBe(50_000);
		await expect(limit).toHaveAttribute("data-minor", "50000");
		await expect(row).toContainText("Only this month");
		await expect(setLimit).toBeHidden();
		await undo(page, said, "envelope.revertLimit");
		await expect(setLimit).toBeVisible();
		await expect(row).toContainText("No limit");
		expect(await limitOf(page)).toBe(0);
	}

	test("Limit: 500 is saved and its answer lost, 5000 typed over it is not stored", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await startBook(page, "LIMITS");
		const { sheet, save } = await openLimit(page, "500");
		const sent = await loseAnswers(page, "envelope.setLimit");
		await page.route(ASK, (route) => route.abort());
		await save.click();
		await expectWaiting(sheet);
		expect(await bannedOutputOn(page), "banned output").toEqual([]);

		await sheet.getByRole("textbox", { name: "Amount" }).fill("5000");
		await page.unroute(ASK);
		await save.click();
		const said = toast(page, /Groceries limit is/);
		await expect(said).toContainText(/ \$500(\.00)? this month\. /);
		await expect(said).toContainText(EARLIER);
		await expect(sheet).toBeHidden();
		expect(sent.count).toBe(1);
		await expect500ThenUndo(page, said);
	});

	test("Limit: a save that never reached the server is stored once by the next press", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await startBook(page, "LIMITS");
		const { sheet, save } = await openLimit(page, "500");
		let tries = 0;
		const SAVE = callsOf("envelope.setLimit");
		await page.route(SAVE, async (route) => {
			tries += 1;
			await route.abort();
		});
		await save.click();
		// It is asked three times over seven seconds, as a late save may still land.
		await expect(toast(page, "Couldn't save. Try again.")).toBeVisible({
			timeout: 20_000,
		});
		expect(tries).toBe(1);
		expect(await limitsStored()).toEqual([]);
		await page.unroute(SAVE);
		await expect(save).toBeEnabled();
		await untilSaved(page, "envelope.setLimit", () => save.click());
		await expect(sheet).toBeHidden();
		const said = toast(page, /Groceries limit is/);
		await expect(said).not.toContainText(EARLIER);
		await expect500ThenUndo(page, said);
	});

	test("A money save travels alone under its key, and no other call has one", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await startBook(page, "LIMITS");
		const requests: Request[] = [];
		page.on("request", (r) => {
			if (new URL(r.url()).pathname.startsWith("/api/trpc/")) requests.push(r);
		});
		const { sheet, save } = await openLimit(page, "500");
		await untilSaved(page, "envelope.setLimit", () => save.click());
		await expect(sheet).toBeHidden();
		await expect500ThenUndo(page, toast(page, /Groceries limit is/));

		const isSave = (r: Request) => callsOf("envelope.setLimit").test(r.url());
		const saves = requests.filter(isSave);
		expect(saves).toHaveLength(1);
		const url = new URL(saves[0]?.url() ?? "");
		expect(url.pathname).toBe("/api/trpc/envelope.setLimit");
		expect(url.searchParams.has("batch")).toBe(false);
		expect(saves[0]?.headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
		const others = requests.filter((r) => !isSave(r));
		const names = others.map((r) => new URL(r.url()).pathname).join(",");
		// A dry run and the Undo, both of them mutations, are among them.
		expect(names).toContain("envelope.setLimitPreview");
		expect(names).toContain("envelope.revertLimit");
		for (const r of others) {
			expect(r.headers()["idempotency-key"], r.url()).toBeUndefined();
			expect(new URL(r.url()).searchParams.get("batch"), r.url()).toBe("1");
		}
	});

	test("Move from Wealth: the move is saved and its answer lost, so counting the money too is not", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await startBook(page, "FLEX");
		const { id: accountId } = await trpcMutation<{ id: string }>(
			page,
			"wealth.createAsset",
			{
				name: "E2E Broker",
				type: "INVESTMENT",
				currency: "USD",
				balance: 300,
				isLiquid: true,
			},
		);
		const balance = async () =>
			(
				await sql<{ balance: string; countedUnits: string }>(
					`SELECT "balance", "countedUnits" FROM "asset_account" WHERE id = $1`,
					[accountId],
				)
			).map((a) => [Number(a.balance), Number(a.countedUnits)])[0];
		const notPlanned = page
			.locator('[data-slot="budget-rail"]')
			.locator('[data-figure="budget.notPlannedYet"]');
		const before = (await month(page)).toAssign.amount.minor;
		await openBudget(page);
		await expect(notPlanned).toHaveAttribute("data-minor", String(before));

		await page
			.locator('[data-slot="budget-rail"]')
			.getByRole("button", { name: "Move from Wealth" })
			.click();
		const sheet = page.getByRole("dialog", { name: "Move from Wealth" });
		// USD 100 left the account and ARS 141,200 arrived.
		const amounts = sheet.getByRole("textbox", { name: "Amount" });
		await expect(amounts).toHaveCount(2);
		await amounts.nth(0).fill("100");
		await amounts.nth(1).fill("141200");
		const save = sheet.getByRole("button", { name: "Move in" });
		await expect(
			sheet.getByRole("region", { name: "What this changes" }),
		).toContainText("141,200", { timeout: 15_000 });
		await expect(save).toBeEnabled();
		const moves = await loseAnswers(page, "entry.transfer.save");
		let counts = 0;
		page.on("request", (r) => {
			if (callsOf("wealth.income.moveIn.save").test(r.url())) counts += 1;
		});
		await page.route(ASK, (route) => route.abort());
		await save.click();
		await expectWaiting(sheet);

		await sheet.getByRole("radio", { name: "No, just count it" }).click();
		await expect(amounts).toHaveCount(1);
		await page.unroute(ASK);
		await save.click();
		const said = toast(page, /^Moved .*141,200/);
		await expect(said).toContainText(EARLIER);
		await expect(sheet).toBeHidden();
		await said.hover();
		expect([moves.count, counts]).toEqual([1, 0]);
		const rows = await sql<{ amount: string; countOnly: boolean }>(
			`SELECT w."amount", w."countOnly" FROM "wealth_transfer" w JOIN "budget_book" b ON b.id = w."bookId" WHERE b."createdById" = $1`,
			[MARTIN.id],
		);
		expect(rows.map((r) => [Number(r.amount), r.countOnly])).toEqual([
			[141_200, false],
		]);
		expect(await balance()).toEqual([200, 0]);
		const after = (await month(page)).toAssign.amount.minor;
		expect(after - before).toBe(14_120_000);
		await expect(notPlanned).toHaveAttribute("data-minor", String(after));

		await undo(page, said, "wealth.transfers.delete.save");
		await expect(notPlanned).toHaveAttribute("data-minor", String(before));
		expect(await balance()).toEqual([300, 0]);
	});
});

test.describe("People", () => {
	test.use({ storageState: personaStorageState(SOFIA.username) });

	const person = { participantType: "user", participantId: MARTIN.id };
	interface Context {
		lines: unknown[];
		everything: { minor: number; currency: string } | null;
	}
	const owed = (page: Page) =>
		trpcQuery<Context>(page, "people.settleContext", { person });
	const payments = async () =>
		(
			await sql<{ id: string }>(
				`SELECT id FROM "payment" WHERE $1 IN ("payerId", "payeeId") AND $2 IN ("payerId", "payeeId")`,
				[SOFIA.id, MARTIN.id],
			)
		).length;

	/** Everything with Martín, ready to record. */
	async function openEverything(page: Page) {
		await page.setViewportSize(DESKTOP);
		await gotoReady(page, `/people/user/${MARTIN.id}`);
		await page
			.getByRole("main")
			.getByRole("button", { name: "Settle up" })
			.first()
			.click();
		const sheet = page.getByRole("dialog", { name: "Settle up with Martín" });
		await sheet.getByRole("button", { name: /^Everything/ }).click();
		const record = sheet.getByRole("button", { name: /^Record/ });
		await expect(record).toBeEnabled({ timeout: 15_000 });
		// Whatever a sheet says from here on, also for a moment.
		await page.evaluate(() => {
			const said: string[] = [];
			Object.assign(window, { __said: said });
			new MutationObserver(() => {
				for (const el of document.querySelectorAll('[role="dialog"]'))
					said.push(el.textContent ?? "");
			}).observe(document.body, {
				childList: true,
				subtree: true,
				characterData: true,
			});
		});
		return { sheet, record };
	}
	/** Nothing the sheet said since then. */
	async function expectNeverEven(page: Page) {
		const said = await page.evaluate(
			() => (window as unknown as { __said: string[] }).__said,
		);
		expect(said.length).toBeGreaterThan(0);
		expect(said.filter((text) => text.includes("Nothing to settle"))).toEqual(
			[],
		);
	}

	/** Waits for the answer of a query that `action` sets off. */
	async function untilRead(
		page: Page,
		procedure: string,
		action: () => Promise<void>,
	) {
		const read = page.waitForResponse((r) => callsOf(procedure).test(r.url()));
		await action();
		// A streamed answer may never report its end (helpers/trpc.ts).
		await Promise.race([(await read).finished(), page.waitForTimeout(2_000)]);
	}

	/** The debt is paid by one payment, which the toast names; Undo brings it back. */
	async function expectPaidThenUndo(
		page: Page,
		before: { owed: Context; payments: number },
		isEdited = false,
	) {
		const said = toast(page, /^Recorded .* (to|from) Martín/);
		await expect(said).toBeVisible();
		await said.hover();
		const { everything } = before.owed;
		const units = Math.floor((everything?.minor ?? 0) / 100);
		expect(units).toBeGreaterThan(0);
		await expect(said).toContainText(units.toLocaleString("en-US"));
		const edited = expect(said);
		await (isEdited ? edited : edited.not).toContainText(EARLIER);
		expect(await payments()).toBe(before.payments + 1);
		expect((await owed(page)).lines).toEqual([]);
		await undo(page, said, "people.undoPayment");
		await expect
			.poll(async () => (await owed(page)).everything)
			.toEqual(everything);
		expect(await payments()).toBe(before.payments);
	}

	test("Settle up: the whole debt is paid and the answer lost, and the sheet ends on that payment", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const { sheet, record } = await openEverything(page);
		const before = { owed: await owed(page), payments: await payments() };
		const sent = await loseAnswers(page, "settlement.paymentRecord");
		await record.click();
		await expect(sheet).toBeHidden({ timeout: 15_000 });
		expect(sent.count).toBe(1);
		await expectNeverEven(page);
		await expectPaidThenUndo(page, before);
	});

	test("Settle up: the debt is read again before the server can be asked, and the sheet still ends on the payment", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		const { sheet, record } = await openEverything(page);
		const before = { owed: await owed(page), payments: await payments() };
		const sent = await loseAnswers(page, "settlement.paymentRecord");
		let answer = () => {};
		const held = new Promise<void>((done) => {
			answer = done;
		});
		await page.route(ASK, async (route) => {
			await held;
			await route.continue();
		});
		await record.click();
		await expect(sheet.getByRole("status")).toContainText("checking now");
		// The other way round: the sheet reads what is owed again, and it is paid.
		await untilRead(page, "people.settleContext", () =>
			sheet.getByRole("radio", { name: "Martín paid me" }).click(),
		);
		await expect(sheet.getByRole("status")).toContainText("checking now");
		answer();
		await expect(sheet).toBeHidden({ timeout: 15_000 });
		expect(sent.count).toBe(1);
		await expectNeverEven(page);
		await expectPaidThenUndo(page, before, true);
	});
});

test.describe("Projects", () => {
	test.use({ storageState: personaStorageState(SOFIA.username) });
	test("New project: it is made and the answer lost, and there is one, which Undo deletes", async ({
		page,
	}) => {
		test.setTimeout(180_000);
		await page.setViewportSize(DESKTOP);
		await gotoReady(page, "/projects");
		await page.getByRole("button", { name: "New project" }).first().click();
		const sheet = page.getByRole("dialog", { name: "New project" });
		const name = sheet.getByRole("textbox", { name: "Name" });
		await name.fill("E2E lost trip");
		const sent = await loseAnswers(page, "project.create");
		await page.route(ASK, (route) => route.abort());
		const create = sheet.getByRole("button", { name: "Create project" });
		await create.click();
		await expectWaiting(sheet);
		await name.fill("E2E second trip");
		await page.unroute(ASK);
		await create.click();
		const said = toast(page, "Created E2E lost trip");
		await expect(said).toContainText(EARLIER);
		await expect(sheet).toBeHidden();
		await said.hover();
		const mine = async () =>
			(await trpcQuery<{ name: string }[]>(page, "project.list", {}))
				.map((p) => p.name)
				.filter((n) => n.startsWith("E2E "));
		expect(sent.count).toBe(1);
		expect(await mine()).toEqual(["E2E lost trip"]);
		await expect(
			page.getByRole("main").getByText("E2E lost trip"),
		).toBeVisible();
		await undo(page, said, "project.delete");
		await expect(page.getByRole("main").getByText("E2E lost trip")).toHaveCount(
			0,
		);
		expect(await mine()).toEqual([]);
	});
});
