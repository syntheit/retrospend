import { expect, type Page, test } from "../fixtures/sealed-guard";
import { takeTrustedTypesViolations } from "../fixtures/trusted-types";
import { gotoReady } from "../helpers/navigation";

/** Puts a string of markup in an HTML sink, as an injected script would. */
function writeMarkup(
	page: Page,
): Promise<{ refused: boolean; children: number }> {
	return page.evaluate(() => {
		const target = document.createElement("div");
		try {
			target.innerHTML = "<b>planted</b>";
		} catch (error) {
			return { refused: error instanceof TypeError, children: 0 };
		}
		return { refused: false, children: target.childElementCount };
	});
}

test("a string put in innerHTML is reported with its sink and page", async ({
	page,
}) => {
	await gotoReady(page, "/login");
	await writeMarkup(page);
	await expect
		.poll(() => takeTrustedTypesViolations().join("\n"))
		.toContain("innerHTML|<b>planted</b>");
});

test("a violation fails the test that causes it", async ({ page }) => {
	// Passes only when this test fails, which the guard's teardown does.
	test.fail();
	await gotoReady(page, "/login");
	await writeMarkup(page);
});
