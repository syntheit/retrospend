/**
 * Turning protection on and off as the phone does it, end to end: the app's
 * flow (apps/mobile/src/protection/switch.ts) over the real routes, real
 * sealing and the server's own code in the built bundle, on an account with a
 * row in every sealed table.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import {
	type Marker,
	type SwitchParts,
	turnOff,
	turnOn,
} from "../../../packages/device-account/src/switch";
import type {
	Progress,
	TurnResult,
} from "../../../packages/device-account/src/turn";
import { bundle } from "../../../packages/device-server/build";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { loadHere } from "../../../packages/device-server/test/phone";
import { confirmedIn } from "../../../packages/device-sync/src";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "../parity/rates";
import { adminDb } from "../pg-harness";
import {
	accountKeys,
	hostFor,
	type Net,
	openPhone,
	remote,
	timed,
} from "./phone-kit";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

let device: typeof Bundle;
let rates: RateSeed;
beforeAll(async () => {
	device = loadHere(await bundle());
	rates = await seedParityRates(30);
}, 120_000);
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;

/** An account and one phone of it, signed in. */
async function world(options?: { recovery?: boolean }) {
	const account: FullAccount = await fullAccount();
	const { userId } = account.ledger;
	await addKeys(userId, options);
	const headers = await asMobile(userId);
	const net: Net = { sent: [] };
	const api = remote(() => headers, net);
	const keys = accountKeys();
	const input = { userId, api, keys, bundle: device };
	let marker: Marker | null = null;
	const steps: Progress[] = [];
	const parts = async (over: Partial<SwitchParts> = {}) =>
		({
			api,
			timed: { short: timed, long: timed },
			host: await hostFor(input),
			authKey: secretOf(userId),
			unsent: async () => 0,
			marker: {
				get: async () => marker,
				set: async (next) => {
					marker = next;
				},
			},
			newKey: () => crypto.randomUUID(),
			onProgress: (p) => void steps.push(p),
			signal: new AbortController().signal,
			...over,
		}) satisfies SwitchParts;
	return {
		account,
		userId,
		net,
		input,
		steps,
		parts,
		marker: () => marker,
		on: async (over?: Partial<SwitchParts>): Promise<TurnResult> =>
			turnOn(await parts(over)),
	};
}

describe("turning on", () => {
	it("seals everything, finds every answer equal and commits", async () => {
		const w = await world();
		const from = Date.now();
		const result = await w.on();
		console.log("turn-on ms", Date.now() - from, "steps", w.steps.length);
		expect(result).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(w.marker()).toBeNull();
		expect([...new Set(w.steps.map((s) => s.step))]).toEqual([
			"checking",
			"reading",
			"sealing",
			"verifying",
			"finishing",
		]);
	}, 240_000);
});
