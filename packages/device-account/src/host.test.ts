import { afterEach, expect, it, vi } from "vitest";
import { accountHost } from "./host";

afterEach(() => vi.unstubAllEnvs());

it("reads days in the account's zone, and never in the phone's when there is none", async () => {
	vi.stubEnv("TZ", "Asia/Tokyo");
	expect(new Date(0).getHours()).toBe(9);
	let timeZone: string | null = null;
	const host = await accountHost(
		{
			userId: "me",
			api: {
				sync: {
					sharedRows: async () => ({
						rows: [{ table: "User", row: { id: "me", timeZone } }],
					}),
				},
			} as never,
			timed: (run) => run({}),
			primitives: {} as never,
			keys: () => null,
			bundle: {} as never,
			now: Date.now,
			defaultName: () => "Everything else",
			warn: () => undefined,
		},
		null,
	);
	expect([host.timeZone(), host.savedZone()]).toEqual(["UTC", null]);
	await host.rows.shared();
	expect([host.timeZone(), host.savedZone()]).toEqual(["UTC", null]);
	timeZone = "America/Bogota";
	await host.rows.shared();
	expect([host.timeZone(), host.savedZone()]).toEqual([
		"America/Bogota",
		"America/Bogota",
	]);
});
