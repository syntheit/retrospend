/**
 * The screens, sheets and dialogs no other flow opens, visited so that the
 * Trusted Types guard sees them (fixtures/trusted-types.ts). The guard fails
 * the test; the assertions here only show that the screen came up.
 */
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import {
	personaStorageState,
	TEST_USER,
	USER_STORAGE_STATE,
} from "../constants";
import { SOFIA } from "../fixtures/personas";
import { expect, type Page, test } from "../fixtures/sealed-guard";
import { gotoReady } from "../helpers/navigation";
import { useTheme } from "../visual/matrix";

/** Every docs page there is, so a new one is visited too. */
const DOCS_DIR = join(process.cwd(), "src/app/(site)/docs");
const DOCS = readdirSync(DOCS_DIR, { recursive: true, encoding: "utf8" })
	.filter((file) => file.endsWith("page.tsx") && !file.includes("["))
	.map((file) =>
		join("/docs", relative(DOCS_DIR, join(DOCS_DIR, file, "..")))
			.split(sep)
			.join("/"),
	);

const SIGNED_OUT = [
	"/",
	"/signup",
	"/auth/confirm-email",
	"/auth/forgot-password",
	"/auth/revert-email",
	"/auth/verify",
	"/claim/not-a-token",
	"/guest-data",
	`/pay/${SOFIA.username}`,
	`/u/${SOFIA.username}`,
	"/privacy",
	"/terms",
	"/releases",
	"/unsubscribe",
	"/docs/api/expenses",
	"/pay/nobody-by-this-name",
];

const SIGNED_IN = [
	"/feedback",
	"/invite-codes",
	"/profile",
	"/settings/privacy",
	"/settings/terms",
	"/people/user/not-a-person",
	"/projects/not-a-project",
	"/device?user_code=ABCD-EFGH",
	"/dev/components",
];

/** The page is up once something on it shows. */
async function visit(page: Page, path: string): Promise<void> {
	await test.step(path, async () => {
		await gotoReady(page, path);
		await expect(page.locator("body")).not.toHaveText(/^\s*$/);
	});
}

for (const theme of ["dark", "light"] as const) {
	test(`signed out pages and every docs page, ${theme}`, async ({ page }) => {
		// The dev server compiles each page on first visit.
		test.setTimeout(600_000);
		await useTheme(page, theme);
		for (const path of [...SIGNED_OUT, ...DOCS]) await visit(page, path);
	});
}

// A page that does not exist is drawn again by the browser, head scripts and all.
test("the not-found page", async ({ page }) => {
	// The last one calls notFound(); the others match no page at all.
	for (const path of [
		"/docs/not-a-page",
		"/auth/not-a-page",
		"/docs/api/not-a-group",
	]) {
		await visit(page, path);
		await expect(page.getByText("404")).toBeVisible();
	}
});

// A page that calls notFound() in production is rendered by the browser, and
// the development server has no such page. So: any render of the browser's own
// leaves the head script out, which shows as soon as hydration is over.
test("the theme script is the server's alone", async ({ page }) => {
	const html = await (await page.request.get("/login")).text();
	expect(html).toContain('localStorage.getItem("theme-preference")');
	await gotoReady(page, "/login");
	// Read from the DOM: Playwright's text filters skip script elements.
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					[...document.head.querySelectorAll("script")].filter((script) =>
						script.textContent?.includes("theme-preference"),
					).length,
			),
		)
		.toBe(0);
});

// The docs render their code blocks in the browser when a link is followed.
test("docs pages reached by their links, and a select", async ({ page }) => {
	test.setTimeout(300_000);
	await page.setViewportSize({ width: 1440, height: 900 });
	await gotoReady(page, "/docs");
	for (const path of [
		"/docs/self-hosting",
		"/docs/self-hosting/reverse-proxy",
		"/docs/configuration/database",
		"/docs/features/multi-currency",
	]) {
		await page.locator(`a[href="${path}"]`).first().click();
		await page.waitForURL((url) => url.pathname === path);
		await page.waitForLoadState("networkidle");
	}
	await expect(page.getByRole("combobox").first()).toBeVisible();
	await page.getByRole("combobox").first().click();
	await expect(page.getByRole("listbox")).toBeVisible();
	await page.keyboard.press("Escape");
	await page.locator('a[href="/docs/self-hosting"]').first().click();
	await expect(page.locator(".docs-code-block pre").first()).toBeVisible();
});

test.describe("signed in", () => {
	test.use({ storageState: personaStorageState(SOFIA.username) });

	for (const theme of ["dark", "light"] as const) {
		test(`the other pages, ${theme}`, async ({ page }) => {
			test.setTimeout(600_000);
			await useTheme(page, theme);
			for (const path of SIGNED_IN) await visit(page, path);
		});
	}

	test("the category sheet, its editor and a data export", async ({ page }) => {
		await gotoReady(page, "/settings#categories");
		await page
			.locator("#categories")
			.getByRole("button", { name: "Add category" })
			.first()
			.click();
		const sheet = page.getByRole("dialog");
		await expect(sheet).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(sheet).toHaveCount(0);

		const download = page.waitForEvent("download");
		await page
			.locator("#data")
			.getByRole("button", { name: /download/i })
			.first()
			.click();
		await download;
	});
});

test.describe("on a blank account", () => {
	test.use({ storageState: USER_STORAGE_STATE });

	test("the photo crop dialog", async ({ page }) => {
		await gotoReady(page, "/profile");
		await page
			.locator('input[type="file"]')
			.first()
			.setInputFiles(join(process.cwd(), "public/android-chrome-192x192.png"));
		const dialog = page.getByRole("dialog", { name: "Crop your photo" });
		await expect(dialog.locator("img")).toBeVisible();
		await page.keyboard.press("Escape");
	});

	test("the two-factor QR code", async ({ page }) => {
		await gotoReady(page, "/settings#security");
		await page
			.locator("#security")
			.getByRole("button", { name: "Turn on" })
			.click();
		const sheet = page.getByRole("dialog", { name: "Turn on two-factor" });
		await sheet.locator("#tf-pw").fill(TEST_USER.password);
		await sheet.getByRole("button", { name: "Continue" }).click();
		// Shown, never verified: the account keeps signing in without a code.
		await expect(sheet.locator("#tf-code")).toBeVisible();
	});
});
