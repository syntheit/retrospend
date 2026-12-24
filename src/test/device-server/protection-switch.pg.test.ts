/**
 * Turning protection on and off as the phone does it, end to end: the app's
 * flow (apps/mobile/src/protection/switch.ts) over the real routes, real
 * sealing and the server's own code in the built bundle, on an account with a
 * row in every sealed table.
 */
import { callOn, clientOver } from "@retrospend/api-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import type { Marker } from "../../../packages/device-account/src/durable-part";
import {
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

let worlds = 100;
/** An account and one phone of it, signed in. */
async function world(options?: { recovery?: boolean }) {
	const account: FullAccount = await fullAccount();
	const { userId } = account.ledger;
	await addKeys(userId, options);
	const headers = { ...(await asMobile(userId)), ...ipFor(++worlds) };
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

/** Everything the server would export, so a refused turn-on can be shown to have changed nothing. */
async function rowsOnServer(w: Awaited<ReturnType<typeof world>>) {
	const rows: unknown[] = [];
	let cursor: string | undefined;
	do {
		const page = await w.input.api.protection.exportRows({
			cursor,
			limit: 1000,
		});
		rows.push(...page.rows);
		cursor = page.nextCursor ?? undefined;
	} while (cursor);
	return rows;
}

describe("turning on", () => {
	it("P39: a turn-on cut off at any step leaves the account as it was, and the next one goes on and commits", async () => {
		const w = await world();
		// The first look at the months writes; from then on nothing may change.
		const offline = (path: string, count: number) => {
			let left = count;
			w.net.before = (request) => {
				if (request.url.includes(path) && --left <= 0)
					throw new TypeError("Network request failed");
			};
		};
		offline("/protection/rows", 1);
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		w.net.before = undefined;
		const before = await rowsOnServer(w);

		const cuts: [string, number][] = [
			["/sync/shared-rows", 1],
			["/budget/", 2],
			["/vault/writes", 1],
			["/vault/changes", 3],
			["/expenses", 6],
		];
		for (const [path, count] of cuts) {
			offline(path, count);
			expect(await w.on(), path).toEqual({ ok: false, reason: "offline" });
			expect(w.marker(), path).toBeNull();
		}
		// The person stopped it, or the app died: a dead app writes nothing more.
		w.net.before = undefined;
		const stop = new AbortController();
		expect(
			await w.on({
				signal: stop.signal,
				onProgress: ({ step }) => step === "verifying" && stop.abort(),
			}),
		).toEqual({ ok: false, reason: "failed", detail: "stopped" });
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await rowsOnServer(w)).toEqual(before);

		// What is in the vault already is not sent again.
		w.net.sent.length = 0;
		w.steps.length = 0;
		const from = Date.now();
		expect(await w.on()).toEqual({ ok: true });
		console.log("turn-on, already uploaded:", Date.now() - from, "ms");
		expect(w.net.sent).not.toContain("POST /api/v1/vault/writes");
		expect(await stateOf(w.userId)).toBe("ON");
		expect([...new Set(w.steps.map((s) => s.step))]).toEqual([
			"checking",
			"reading",
			"sealing",
			"verifying",
			"finishing",
		]);
	}, 300_000);

	it("P37: refuses, and names the answers, unless every one from the sealed copy equals the server's", async () => {
		const w = await world();
		const { handlers } = device;
		const asked = new Set<string>();
		const host = await hostFor({
			...w.input,
			bundle: {
				...device,
				handlers: {
					async run(db, call) {
						const outcome = await handlers.run(db, call);
						asked.add(call.route.join("."));
						return outcome.ok
							? { ok: true, value: { off: outcome.value } }
							: { ok: true, value: null };
					},
				},
			},
		});
		const result = await w.on({ host });
		expect(result).toMatchObject({ ok: false, reason: "figures_differ" });
		const named = (result as { detail: string }).detail.split(" ");
		expect(new Set(named)).toEqual(asked);
		expect(named).toEqual(
			expect.arrayContaining(["budget.month", "accounts.netWorth"]),
		);
		expect(await stateOf(w.userId)).toBe("OFF");
	}, 240_000);

	it("asks a differing answer once more, because a rate may come in between two answers", async () => {
		const w = await world();
		const { handlers } = device;
		let lies = 1;
		const host = await hostFor({
			...w.input,
			bundle: {
				...device,
				handlers: {
					run: async (db, call) =>
						call.route[1] === "netWorth" && lies-- > 0
							? { ok: true, value: "the old rate" }
							: handlers.run(db, call),
				},
			},
		});
		expect(await w.on({ host })).toEqual({ ok: true });
	}, 240_000);

	it("starts over when a row changed on the way, and gives up when it never holds still", async () => {
		const w = await world();
		const edit = async () => {
			await adminDb.expense.updateMany({
				where: { userId: w.userId },
				data: { excludeFromAnalytics: edits % 2 === 0 },
			});
		};
		let edits = 0;
		w.net.before = async (request) => {
			if (request.url.endsWith("/me/protection/on") && edits++ < 99)
				await edit();
		};
		expect(await w.on()).toEqual({ ok: false, reason: "changed" });
		expect(edits).toBe(3);
		expect(await stateOf(w.userId)).toBe("OFF");
		edits = 98;
		// Each commit proves the password, and the server takes five in a while.
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
	}, 300_000);

	it("a commit whose answer was lost is asked about, never sent as another one", async () => {
		const w = await world();
		const keys: (string | null)[] = [];
		let online = true;
		w.net.before = (request) => {
			if (!online) throw new TypeError("Network request failed");
			if (request.url.endsWith("/me/protection/on"))
				keys.push(request.headers.get("idempotency-key"));
		};
		w.net.after = (request) => {
			if (!request.url.endsWith("/me/protection/on")) return;
			if (keys.length === 2) online = false;
			throw new TypeError("Network request failed");
		};
		// It happened, and this phone cannot know: it says so and remembers.
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		expect(new Set(keys).size).toBe(1);
		expect(w.marker()).toEqual({ flow: "on", sent: keys[0] });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()).toEqual({ flow: "on", sent: keys[0] });
		online = true;
		w.net.sent.length = 0;
		expect(await w.on()).toEqual({ ok: true });
		expect(w.net.sent).toEqual(["GET /api/v1/me"]);
	}, 240_000);

	it("refuses with unsent changes, without keys, and says what else stands in the way", async () => {
		const w = await world({ recovery: false });
		expect(await w.on({ unsent: async () => 1 })).toEqual({
			ok: false,
			reason: "unsent_changes",
		});
		const { keys: _, ...host } = await hostFor(w.input);
		expect(await w.on({ host: { ...host, keys: () => null } })).toEqual({
			ok: false,
			reason: "failed",
			detail: "locked",
		});
		// Nothing was sent for either.
		expect(w.net.sent).toEqual([]);
		expect(await w.on({ authKey: "A".repeat(43) })).toEqual({
			ok: false,
			reason: "failed",
			detail: "wrong_password",
		});
		expect(await w.on()).toEqual({ ok: false, reason: "no_recovery_key" });
		expect(await stateOf(w.userId)).toBe("OFF");
	}, 240_000);

	it("says when a budget shared with someone else stands in the way", async () => {
		const w = await world();
		const { bobId } = w.account.ledger;
		await adminDb.budgetBook.create({
			data: {
				createdById: bobId,
				isPersonal: false,
				currency: "ARS",
				startDate: new Date(),
				startMonth: 202612,
				members: { create: [{ userId: bobId }, { userId: w.userId }] },
			},
		});
		expect(await w.on()).toEqual({
			ok: false,
			reason: "failed",
			detail: "shared_budget",
		});
		expect(await stateOf(w.userId)).toBe("OFF");
	}, 240_000);

	it("a table or a column this app does not know stops it before anything is sealed", async () => {
		const w = await world();
		const newer = async (
			change: (row: { table: string; row: object }) => void,
		) => {
			w.net.sent.length = 0;
			const real = callOn(w.input.api);
			return w.on({
				api: clientOver(async (path, input, options) => {
					const answer = await real(path, input, options);
					if (path[1] === "exportRows")
						change((answer as { rows: never[] }).rows[0] as never);
					return answer;
				}),
			});
		};
		expect(
			await newer((r) => {
				r.table = "Pension";
			}),
		).toEqual({ ok: false, reason: "app_update", detail: "Pension" });
		expect(
			await newer((r) => {
				Object.assign(r.row, { newColumn: 1 });
			}),
		).toMatchObject({ ok: false, reason: "app_update" });
		expect(w.net.sent).not.toContain("POST /api/v1/vault/writes");
	}, 240_000);
});
