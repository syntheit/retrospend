import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/sealed-guard";

// A bundled logo is a file under public/, served straight to the browser. This
// proves the built app sends it through the proxy, so the page's
// Content-Security-Policy is on it, and that it is served as an image.

test.use({ storageState: { cookies: [], origins: [] } });

test("a logo file is served as an SVG image with the Content-Security-Policy", async ({
	request,
}) => {
	const logos: { slug: string }[] = JSON.parse(
		readFileSync(
			join(process.cwd(), "src/lib/account-icons/logos.json"),
			"utf8",
		),
	);
	const logo = logos[0];
	if (!logo) throw new Error("no bundled logos");
	const res = await request.get(`/images/account-logos/${logo.slug}.svg`);
	expect(res.status()).toBe(200);
	const headers = res.headers();
	expect(headers["content-type"]).toContain("image/svg+xml");
	expect(headers["content-security-policy"]).toContain("default-src 'self'");
	expect(headers["content-security-policy"]).toContain("object-src 'none'");
	expect(headers["x-content-type-options"]).toBe("nosniff");
});
