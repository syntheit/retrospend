import { E2E_BASE_URL } from "../constants";
import { expect, type Page, test } from "../fixtures/sealed-guard";
import { gotoReady, waitUntilReady } from "../helpers/navigation";

// A new account through the form. Its address is tried at the sign-in first, as
// someone does who is not sure: the server answers that like any other account,
// and the browser must not hold it against the account made after. No password
// leaves the page at any step.
test.use({ storageState: { cookies: [], origins: [] } });

const PASSWORD = "Sign-up é e2e 2026";

async function signIn(page: Page, email: string) {
	await gotoReady(page, "/login");
	await page.fill("#email", email);
	await page.fill("#password", PASSWORD);
	await page.click('button[type="submit"]');
}

test("an address is tried, signs up in the same browser, and signs in again", async ({
	page,
}) => {
	test.setTimeout(120_000);
	// Its own address for each run, so a retry starts over.
	const name = `signup${Date.now().toString(36)}`;
	const email = `${name}@example.com`;
	let typed = 0;
	page.on("request", (req) => {
		if (req.postData()?.includes("e2e 2026")) typed++;
	});

	await signIn(page, email);
	await expect(page.getByText("Invalid email or password")).toBeVisible({
		timeout: 60_000,
	});

	await gotoReady(page, "/signup");
	await page.fill("#fullName", "Sign Up");
	await page.fill("#email", email);
	await page.fill("#username", name);
	await page.fill("#password", PASSWORD);
	await page.fill("#confirmPassword", PASSWORD);
	const terms = page.locator("#terms");
	if (await terms.count()) await terms.click();
	await page.click('button[type="submit"]');
	await page.waitForURL(/\/home/, { timeout: 60_000 });
	await waitUntilReady(page);

	await page.request.post("/api/auth/sign-out", {
		headers: { Origin: E2E_BASE_URL },
		data: {},
	});
	await page.context().clearCookies();
	await signIn(page, email);
	await page.waitForURL(/\/home/, { timeout: 60_000 });
	expect(typed).toBe(0);
});
