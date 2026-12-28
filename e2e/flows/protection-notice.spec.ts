import { E2E_DATABASE_URL } from "../constants";
import {
	PROTECTED_USER,
	protectedProjectId,
} from "../fixtures/protected-user";
import { expect, type Page, test } from "../fixtures/sealed-guard";
import { loginAs } from "../helpers/auth";
import { gotoReady } from "../helpers/navigation";
import {
	contextFor,
	THEMES,
	useTheme as applyTheme,
	WIDTHS,
} from "../visual/matrix";

// An account with Advanced protection on reads its data on the phone. On the
// web every page but Settings and Profile is one notice, and nothing the
// server would refuse is asked for. One sign-in for the whole file.
test.use({ storageState: { cookies: [], origins: [] } });

// Screenshots in light and dark at 1440 and 390, written where E2E_SHOTS_DIR
// points (the owner's review folder). Off by default.
const SHOTS = process.env.E2E_SHOTS_DIR;

async function expectNotice(page: Page, url: string) {
	await gotoReady(page, url);
	await expect(page.getByText("Your data is protected")).toBeVisible();
	await expect(
		page.getByText("Open Retrospend on your phone to see it."),
	).toBeVisible();
}

test("a protected account sees one notice, opens Security settings and signs out", async ({
	page,
	browser,
}) => {
	test.setTimeout(240_000);
	// A refused v1 call is a 403. tRPC's batch stream answers 200 whatever each
	// call got, so its bodies are read for the refusal's code.
	const refused: string[] = [];
	let trpcRead = 0;
	page.on("response", (res) => {
		if (res.status() === 403) refused.push(new URL(res.url()).pathname);
	});
	await page.route("**/api/trpc/**", async (route) => {
		const response = await route.fetch();
		const body = await response.text();
		trpcRead++;
		if (body.includes("protected_account"))
			refused.push(new URL(route.request().url()).pathname);
		await route.fulfill({ response, body });
	});

	await loginAs(page, PROTECTED_USER.email, PROTECTED_USER.password);
	const project = `/projects/${await protectedProjectId(E2E_DATABASE_URL)}`;
	for (const url of ["/home", "/budget", project])
		await expectNotice(page, url);

	await page.getByRole("link", { name: "Security settings" }).click();
	await page.waitForURL(/\/settings#security/);
	await expect(
		page.getByRole("button", { name: "Change password" }),
	).toBeVisible();
	const row = page
		.getByRole("listitem")
		.filter({ hasText: "Advanced protection" });
	await expect(row.getByText("On", { exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "New webhook" })).toBeDisabled();
	await expect(page.getByRole("button", { name: "Open import" })).toBeDisabled();
	await page.waitForLoadState("networkidle");
	expect(trpcRead).toBeGreaterThan(0);
	expect(refused).toEqual([]);
	// Signing out would cut a read still on its way through the route.
	await page.unrouteAll({ behavior: "ignoreErrors" });

	if (SHOTS) {
		const storageState = await page.context().storageState();
		for (const theme of THEMES)
			for (const width of WIDTHS) {
				const context = await browser.newContext({
					...contextFor(width, theme),
					storageState,
				});
				const shot = await context.newPage();
				await applyTheme(shot, theme);
				const save = (name: string) =>
					shot.screenshot({ path: `${SHOTS}/${name}-${theme}-${width}.png` });
				await expectNotice(shot, "/home");
				await save("notice");
				await expectNotice(shot, project);
				await save("project");
				await gotoReady(shot, "/settings");
				await save("settings");
				for (const id of ["payment", "categories", "security", "developer", "data"]) {
					await shot.locator(`#${id}`).scrollIntoViewIfNeeded();
					await shot.locator(`#${id}`).evaluate((el) => el.scrollIntoView());
					await save(`settings-${id}`);
				}
				await context.close();
			}
	}

	await page.getByRole("button", { name: "Sign out" }).click();
	await page.waitForURL(/\/login/);
});
