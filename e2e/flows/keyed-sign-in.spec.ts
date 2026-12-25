import { E2E_BASE_URL, TEST_USER } from "../constants";
import {
	KEYED_KDF,
	KEYED_USER,
	keyedSignInSecret,
} from "../fixtures/keyed-user";
import { OLD_SIGN_IN_USER } from "../fixtures/old-user";
import { expect, test } from "../fixtures/sealed-guard";
import { gotoReady, waitUntilReady } from "../helpers/navigation";

// Every account signs in with a key made from its password in the browser
// (prelogin, Argon2id), never with the password, with Advanced protection keys
// or without. An account from before that sends what was typed once, and the
// sign-in moves it (the personas do that in auth.setup.ts).
test.use({ storageState: { cookies: [], origins: [] } });

test.describe("sign in with protection keys", () => {
	test("prelogin answers a keyed account, a plain one and nobody alike, each with a salt of its own", async ({
		request,
	}) => {
		const ask = async (email: string) =>
			(await request.post("/api/v1/auth/prelogin", { data: { email } })).json();
		expect(await ask(KEYED_USER.email)).toEqual({
			signIn: "argon2id",
			kdf: KEYED_KDF,
		});
		// No account looks like one that has moved.
		for (const email of [TEST_USER.email, "nobody@nowhere.example"])
			expect(await ask(email)).toEqual({
				signIn: "argon2id",
				kdf: { ...KEYED_KDF, salt: expect.stringMatching(/^[\w-]{22}$/) },
			});
	});

	test("the form signs in without WebAssembly, from the JavaScript build", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		await page.addInitScript(() => {
			Reflect.deleteProperty(globalThis, "WebAssembly");
		});
		await gotoReady(page, "/login");
		expect(await page.evaluate(() => "WebAssembly" in globalThis)).toBe(false);
		await page.fill("#email", KEYED_USER.email);
		await page.fill("#password", KEYED_USER.password);
		await page.click('button[type="submit"]');
		// It says it is working while it derives, not that the password is wrong.
		await expect(
			page.getByRole("button", { name: "Signing in" }),
		).toBeVisible();
		await page.waitForURL(/\/home/, { timeout: 60_000 });
	});

	test("the form signs a keyed account in and sends the derived secret, not the password", async ({
		page,
	}) => {
		test.setTimeout(90_000);
		const secret = await keyedSignInSecret();
		let sent: string | undefined;
		page.on("request", (req) => {
			if (req.url().endsWith("/api/auth/sign-in/email"))
				sent = (req.postDataJSON() as { password: string }).password;
		});

		await gotoReady(page, "/login");
		await page.fill("#email", KEYED_USER.email);
		await page.fill("#password", KEYED_USER.password);
		await page.click('button[type="submit"]');
		await page.waitForURL(/\/home/);
		await waitUntilReady(page);

		expect(sent).toBe(secret);
		expect(sent).not.toBe(KEYED_USER.password);
		expect(secret).toHaveLength(43);
	});

	test("the server refuses the typed password of a keyed account", async ({
		request,
	}) => {
		const res = await request.post("/api/auth/sign-in/email", {
			headers: { Origin: E2E_BASE_URL },
			data: { email: KEYED_USER.email, password: KEYED_USER.password },
		});
		expect(res.ok()).toBe(false);
	});
});

test.describe("sign in to an account from before", () => {
	// The sign-in moves it, so a second run would meet another account.
	test.describe.configure({ retries: 0 });

	test("sends what was typed once, moves it, and then never again", async ({
		page,
	}) => {
		test.setTimeout(120_000);
		const { email, password } = OLD_SIGN_IN_USER;
		const typedTo: string[] = [];
		page.on("request", (req) => {
			if (req.postData()?.includes(password))
				typedTo.push(new URL(req.url()).pathname);
		});
		const signIn = async () => {
			await gotoReady(page, "/login");
			await page.fill("#email", email);
			await page.fill("#password", password);
			await page.click('button[type="submit"]');
			await page.waitForURL(/\/home/, { timeout: 60_000 });
			await waitUntilReady(page);
		};
		const form = async () =>
			(
				await (
					await page.request.post("/api/v1/auth/prelogin", { data: { email } })
				).json()
			).signIn;

		expect(await form()).toBe("old");
		await signIn();
		expect(await form()).toBe("argon2id");
		expect(typedTo).toEqual([
			"/api/auth/sign-in/email",
			"/api/trpc/profile.moveSignIn",
		]);

		await page.request.post("/api/auth/sign-out", {
			headers: { Origin: E2E_BASE_URL },
			data: {},
		});
		await page.context().clearCookies();
		await signIn();
		expect(typedTo).toHaveLength(2);
	});
});
