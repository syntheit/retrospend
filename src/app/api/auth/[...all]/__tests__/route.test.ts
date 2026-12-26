/** No answer of the auth route may be kept by a client: they carry tokens. */
import { describe, expect, it, vi } from "vitest";

vi.mock("~/server/better-auth", () => ({
	auth: {
		handler: async () => {
			const headers = new Headers({ "set-auth-token": "t" });
			headers.append("set-cookie", "a=1");
			headers.append("set-cookie", "b=2");
			return new Response('{"token":"t"}', { status: 201, headers });
		},
	},
}));

import { GET, POST } from "../route";

describe("/api/auth", () => {
	it.each([
		["GET", GET],
		["POST", POST],
	] as const)(
		"answers %s with no-store and keeps the rest",
		async (method, route) => {
			const answer = await route(
				new Request("http://localhost/api/auth/get-session", { method }),
			);
			expect(answer.headers.get("cache-control")).toBe("no-store");
			expect(answer.status).toBe(201);
			expect(answer.headers.get("set-auth-token")).toBe("t");
			expect(answer.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
			expect(await answer.json()).toEqual({ token: "t" });
		},
	);
});
