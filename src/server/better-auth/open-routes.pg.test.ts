/** What better-auth answers over HTTP, from the library's own table of routes. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { freshIp } from "~/test/credentials";
import { createTestUser } from "~/test/pg-harness";
import { OPEN_ROUTES } from "./open-routes";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

/** "METHOD /path" of every endpoint the library routes, plugins included. */
const table = Object.values(auth.api).flatMap((endpoint) => {
	const { path, options } = endpoint as unknown as {
		path?: string;
		options: { method: string | string[] };
	};
	return path ? [options.method].flat().map((m) => `${m} ${path}`) : [];
});

const BASE = new URL(auth.options.baseURL ?? "http://localhost:1997").origin;
let userId: string;
beforeAll(async () => {
	userId = (await createTestUser()).user.id;
});

/** Sent the way a browser of a signed-in person would. */
async function answerOf(route: string) {
	const [method = "", path = ""] = route.split(" ");
	return auth.handler(
		new Request(`${BASE}/api/auth${path.replace(/:\w+/g, "x")}`, {
			method,
			headers: {
				origin: BASE,
				"content-type": "application/json",
				...freshIp(),
				...(await webCookieFor(userId)),
			},
			body: method === "GET" ? undefined : "{}",
		}),
	);
}

describe("better-auth's routes", () => {
	it("are read from the library: the core's, every plugin's, and nothing open that it does not have", () => {
		expect(table).toEqual(
			expect.arrayContaining([
				"GET /list-sessions",
				"POST /api-key/create",
				"POST /two-factor/send-otp",
				"GET /expo-authorization-proxy",
				"GET /callback/:id",
			]),
		);
		expect([...OPEN_ROUTES].filter((r) => !table.includes(r))).toEqual([]);
	});

	it.each(table.filter((r) => !OPEN_ROUTES.has(r)))(
		"%s is not found, for a signed-in person too",
		async (route) => {
			expect((await answerOf(route)).status).toBe(404);
		},
	);

	it("have every one our clients call", () => {
		const root = join(import.meta.dirname, "../../..");
		const sources = readdirSync(join(root, "src"), {
			recursive: true,
			encoding: "utf8",
		})
			.filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
			.map((f) => join("src", f))
			.concat("apps/mobile/src/auth/auth-api.ts");
		const calls = new Set(
			sources.flatMap((file) =>
				[
					...readFileSync(join(root, file), "utf8").matchAll(
						/\b(?:authClient|client)\.((?:signIn|signUp|twoFactor|device)(?:\.\w+)?|signOut|useSession)\b/g,
					),
				].map((found) => found[1] ?? ""),
			),
		);
		// The client's own rule: a name per path segment, in kebab case.
		const paths = [...calls].map((call) =>
			call === "useSession"
				? "/get-session"
				: `/${call.replaceAll(".", "/").replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`,
		);
		expect(paths).toEqual(
			expect.arrayContaining(["/sign-in/email", "/device/approve"]),
		);
		const open = new Set([...OPEN_ROUTES].map((r) => r.split(" ")[1]));
		expect(paths.filter((path) => !open.has(path))).toEqual([]);
	});

	it.each([...OPEN_ROUTES])("%s answers", async (route) => {
		expect((await answerOf(route)).status).not.toBe(404);
	});
});
