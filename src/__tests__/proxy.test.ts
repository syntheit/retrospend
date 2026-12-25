import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { config, proxy } from "../proxy";
import { VAULT_WRITES_PATH } from "../server/api/v1/vault/body-limit";

const req = (path: string, cookie?: string) =>
	new NextRequest(`http://localhost:1997${path}`, {
		headers: cookie ? { cookie } : {},
	});

const nonceOf = (csp: string | null) =>
	/'nonce-([^']+)'/.exec(csp ?? "")?.[1];

describe("proxy security headers", () => {
	it("sends a nonce policy on a public page and forwards the nonce to the app", () => {
		const res = proxy(req("/login"));
		const csp = res.headers.get("content-security-policy");
		const nonce = nonceOf(csp);
		expect(nonce).toBeTruthy();
		expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
		// NextResponse.next({ request }) forwards request headers this way.
		expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
		expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(
			csp,
		);
	});

	it("uses a new nonce for every request", () => {
		const a = nonceOf(proxy(req("/login")).headers.get("content-security-policy"));
		const b = nonceOf(proxy(req("/login")).headers.get("content-security-policy"));
		expect(a).not.toBe(b);
	});

	it("covers the sign-in redirect too, and keeps the other headers", () => {
		const res = proxy(req("/activity"));
		expect(res.status).toBe(307);
		expect(res.headers.get("location")).toContain("/login?callbackUrl=%2Factivity");
		expect(nonceOf(res.headers.get("content-security-policy"))).toBeTruthy();
		expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
		expect(res.headers.get("x-frame-options")).toBe("DENY");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
	});

	it.each(["production", "development"])(
		"reports Trusted Types without enforcing it, in %s",
		(mode) => {
			vi.stubEnv("NODE_ENV", mode);
			const res = proxy(req("/activity", "better-auth.session_token=abc"));
			vi.unstubAllEnvs();
			expect(res.status).toBe(200);
			const enforced = res.headers.get("content-security-policy") ?? "";
			expect(nonceOf(enforced)).toBeTruthy();
			expect(enforced).not.toContain("trusted-types");
			// Only the dev server may eval.
			expect(enforced.includes("'unsafe-eval'")).toBe(mode === "development");
			expect(res.headers.get("content-security-policy-report-only")).toBe(
				"require-trusted-types-for 'script'; trusted-types 'none'",
			);
		},
	);
});

describe("proxy coverage of the bundled images", () => {
	// The matcher is a path-to-regexp pattern whose one group is a plain regex.
	const matches = (path: string) =>
		config.matcher.some((m) => new RegExp(`^${m}$`).test(path));

	it("runs on the logo and flag files, and skips only Next's own assets", () => {
		expect(matches("/images/account-logos/ally.svg")).toBe(true);
		expect(matches("/images/flags/ar.svg")).toBe(true);
		expect(matches("/_next/static/chunk.js")).toBe(false);
	});

	it("sends the Content-Security-Policy on a logo file without a session", () => {
		for (const path of [
			"/images/account-logos/ally.svg",
			"/images/flags/ar.svg",
		]) {
			const res = proxy(req(path));
			expect(res.status).toBe(200);
			const csp = res.headers.get("content-security-policy") ?? "";
			expect(csp).toContain("default-src 'self'");
			expect(csp).toContain("object-src 'none'");
			expect(nonceOf(csp)).toBeTruthy();
		}
	});
});

describe("the one route the proxy skips", () => {
	// As Next itself decides it, from the same config.
	const runsOn = (path: string) =>
		unstable_doesMiddlewareMatch({ config, url: path, nextConfig: {} });

	it("skips the vault's write route, whose body it would hold in memory, and nothing near it", () => {
		expect(runsOn(VAULT_WRITES_PATH)).toBe(false);
		expect(runsOn(`${VAULT_WRITES_PATH}?a=1`)).toBe(false);
		for (const path of [
			`${VAULT_WRITES_PATH}x`,
			`${VAULT_WRITES_PATH}/more`,
			"/api/v1/vault/changes",
			"/api/v1/imports",
			"/x/api/v1/vault/writes",
			"/",
			"/activity",
		])
			expect(runsOn(path), path).toBe(true);
	});
});
