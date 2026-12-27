/**
 * A v1 route that fails in a way no code planned for tells the client nothing,
 * so the server's log says it: the route, the error and the place, no value.
 */
import { ORPCError, os } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import { createV1Handler } from "../handler";

const route = os.$context<{ headers: Headers }>();
const router = {
	costs: {
		save: route.route({ method: "GET", path: "/save" }).handler(() => {
			throw new TypeError("no cost for Dinner with Ana");
		}),
		refuse: route.route({ method: "GET", path: "/refuse" }).handler(() => {
			throw new ORPCError("not_found", { status: 404, message: "Ana" });
		}),
	},
};

async function get(path: string) {
	const spy = vi.spyOn(console, "error").mockImplementation(() => {});
	const res = await createV1Handler(router as never)(
		new Request(`http://localhost/api/v1${path}`),
	);
	const lines = spy.mock.calls.map((call) => call.join(" "));
	spy.mockRestore();
	return { status: res.status, body: await res.text(), lines };
}

describe("the server's line about a v1 failure", () => {
	it("names the route, the error and the place, not the message", async () => {
		const { status, body, lines } = await get("/save");
		expect(status).toBe(500);
		expect(body).not.toContain("Ana");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(
			/^\[api v1\] costs\.save failed: TypeError\n {4}at /,
		);
		expect(lines[0]).toContain("log-unplanned.test.ts");
		expect(lines[0]).not.toContain("Ana");
	});

	it("leaves out what a route refuses on purpose", async () => {
		const { status, lines } = await get("/refuse");
		expect(status).toBe(404);
		expect(lines).toEqual([]);
	});
});
