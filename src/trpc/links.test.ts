// @vitest-environment jsdom
import { createTRPCClient } from "@trpc/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppRouter } from "~/server/api/root";
import { appLinks } from "./links";

/** The app's own links over a server that notes what arrives. */
function open() {
	const sent: { url: URL; headers: Headers }[] = [];
	const client = createTRPCClient<AppRouter>({
		links: appLinks({
			url: "http://localhost/api/trpc",
			fetch: async (input, init) => {
				const url = new URL(String(input));
				sent.push({ url, headers: new Headers(init?.headers as HeadersInit) });
				const end = { result: { data: { json: { is: "unknown" } } } };
				return Response.json(url.searchParams.has("batch") ? [end] : end);
			},
		}),
	});
	const ask = (idempotencyKey?: string) =>
		client.writes.ask
			.mutate(
				{ key: "k", path: "p", input: {} },
				{ context: { idempotencyKey } },
			)
			.catch(() => undefined);
	return { sent, ask };
}

beforeEach(() => {
	localStorage.setItem("guest_session_token", "guest");
	localStorage.setItem("viewer_link_id", "link");
});
afterEach(() => {
	localStorage.clear();
	vi.restoreAllMocks();
});

it("sends a keyed save in a request of its own, with its key and every header the others have", async () => {
	const { sent, ask } = open();
	await ask("opening-1");
	await ask();
	const [keyed, plain] = sent;
	expect(keyed?.url.pathname).toBe("/api/trpc/writes.ask");
	expect(keyed?.url.searchParams.has("batch")).toBe(false);
	expect(keyed?.headers.get("idempotency-key")).toBe("opening-1");
	expect(plain?.url.searchParams.has("batch")).toBe(true);
	expect(plain?.headers.has("idempotency-key")).toBe(false);
	for (const name of [
		"x-trpc-source",
		"x-timezone",
		"x-guest-token",
		"x-viewer-link-id",
	]) {
		expect(plain?.headers.get(name), name).toBeTruthy();
		expect(keyed?.headers.get(name), name).toBe(plain?.headers.get(name));
	}
});
