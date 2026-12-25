// A device's two records in memory (src/client/records.ts), with every call
// watched. `keys` is the stored text, so a test can start from any of them.
import { vi } from "vitest";
import type { DeviceRecords } from "../src/client";

export function fakeRecords(start: { seen?: boolean; keys?: string } = {}) {
	const state = { seen: start.seen === true, keys: start.keys ?? null };
	return {
		state,
		seen: {
			has: vi.fn(async () => state.seen),
			set: vi.fn(async () => {
				state.seen = true;
			}),
		},
		keys: {
			get: vi.fn(async (): Promise<string | null> => state.keys),
			set: vi.fn(async (salt: string) => {
				state.keys = salt;
			}),
			forget: vi.fn(async () => {
				state.keys = null;
			}),
		},
	} satisfies DeviceRecords & { state: unknown };
}
