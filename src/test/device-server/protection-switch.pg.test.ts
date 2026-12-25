/**
 * Turning protection on and off as the phone does it, end to end: the app's
 * flow (apps/mobile/src/protection/switch.ts) over the real routes, real
 * sealing and the server's own code in the built bundle, on an account with a
 * row in every sealed table.
 */

import { randomUUID } from "node:crypto";
import { callOn, clientOver } from "@retrospend/api-client";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { asMobile } from "~/server/api/v1/core/__tests__/harness";
import { handleV1Request } from "~/server/api/v1/handler";
import { ipFor } from "~/server/api/v1/vault/__tests__/vault-route-support";
import { createUserScopedDb } from "~/server/db";
import { seedUser } from "~/server/services/envelope/__tests__/pg-fixture";
import { exportAccountZip } from "~/server/services/export/account-zip";
import { GENERAL_SETTINGS_SELECT } from "~/server/services/general-settings.service";
import {
	addKeys,
	cleanUpKeys,
	fullAccount,
	secretOf,
} from "~/server/services/protection/switch-test-support";
import type { AssetType, Prisma } from "~prisma";
import {
	type Marker,
	stagedMarkOf,
} from "../../../packages/device-account/src/durable-part";
import {
	personalReads,
	type Read,
} from "../../../packages/device-account/src/reads";
import {
	type OnParts,
	turnOn,
} from "../../../packages/device-account/src/switch";
import type {
	Progress,
	TurnResult,
} from "../../../packages/device-account/src/turn";
import {
	dropLeftStaged,
	type OffParts,
	settleOff,
	turnOff,
} from "../../../packages/device-account/src/turn-off";
import schema from "../../../packages/device-db/src/model-schema.json";
import { bundle } from "../../../packages/device-server/build";
import { protectedClient } from "../../../packages/device-server/src";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { loadHere } from "../../../packages/device-server/test/phone";
import {
	confirmedIn,
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { holdsPeriod } from "../../../packages/device-sync/src/action-log";
import { type LedgerProfile, P13_PROFILES } from "../device-ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "../parity/rates";
import { adminDb, fixtureDb, openTransactionsEnded } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import {
	accountKeys,
	hostFor,
	type Net,
	openPhone,
	remote,
	stamps,
	timed,
} from "./phone-kit";

endsWithProtectionOff();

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

/** The one fullAccount seeds with. */
const PROFILE = P13_PROFILES[
	"ARS home, alias zone, official default"
] as LedgerProfile;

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

const zoneOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { timeZone: true },
		})
	).timeZone;

const DEBTS = [
	"LIABILITY_LOAN",
	"LIABILITY_CREDIT_CARD",
	"LIABILITY_MORTGAGE",
] satisfies AssetType[];

interface Column {
	type: string;
	optional?: boolean;
	max?: number;
	values?: string[];
	default?: { fn?: string; value?: unknown };
}
const USER_COLUMNS = Object.entries(
	schema.User.fields as Record<string, Column>,
);
/** Columns of a user no test can set and still turn protection on. */
const LEFT_AS_THEY_ARE: Readonly<Record<string, string>> = {
	isActive: "a disabled account cannot sign in",
	protectionState: "what the turn-on itself sets",
	dataKeySince: "names a key in the keystore, which the account may not have",
};
/** Where a text has to mean something. */
const TEXTS: Readonly<Record<string, string>> = {
	defaultCurrency: "EUR",
	homeCurrency: "ARS",
	language: "es",
	monthlyIncomeCurrency: "EUR",
	timeZone: "Asia/Tokyo",
};

const isDefault = (value: unknown, { default: given }: Column) =>
	!given?.fn &&
	JSON.stringify(value ?? null) === JSON.stringify(given?.value ?? null);

/** Another value than the default, by the column's type. */
function otherValue(name: string, column: Column): unknown {
	const { type, values, max } = column;
	if (type === "Boolean") return column.default?.value !== true;
	if (type === "Enum") return values?.find((v) => v !== column.default?.value);
	if (type === "Int") return Number(column.default?.value ?? 0) + 1;
	if (type === "DateTime") return new Date("2026-02-03T04:05:06Z");
	if (type === "String" && TEXTS[name]) return TEXTS[name];
	if (type === "String" && column.optional)
		return `${name} ${randomUUID()}`.slice(0, max);
	throw new Error(`User.${name}: say what another value than its default is`);
}

/** Gives the account another value than the default in every column of its user row. */
async function noDefaultLeft(userId: string) {
	const row = () =>
		adminDb.user.findUniqueOrThrow({ where: { id: userId } }) as Promise<
			Record<string, unknown>
		>;
	const columns = USER_COLUMNS.filter(([name]) => !LEFT_AS_THEY_ARE[name]);
	const before = await row();
	await adminDb.user.update({
		where: { id: userId },
		data: Object.fromEntries(
			columns
				.filter(([name, column]) => isDefault(before[name], column))
				.map(([name, column]) => [name, otherValue(name, column)]),
		) as Prisma.UserUpdateInput,
	});
	const after = await row();
	expect(
		columns.filter(([name, c]) => isDefault(after[name], c)).map(([n]) => n),
	).toEqual([]);
}

let worlds = 100;
/** An account and one phone of it, signed in. */
async function world({
	bare,
	before = async () => undefined,
	...options
}: {
	/** What the account did before it is turned on. */
	before?: (userId: string) => Promise<unknown>;
	recovery?: boolean;
	/** Somebody who never made a budget and has nothing yet. */
	bare?: boolean;
} = {}) {
	const full = bare ? null : await fullAccount();
	const userId = full?.ledger.userId ?? (await seedUser()).user.id;
	await before(userId);
	await addKeys(userId, options);
	const session = {
		headers: { ...(await asMobile(userId)), ...ipFor(++worlds) } as Record<
			string,
			string
		>,
	};
	const net: Net = { sent: [] };
	const api = remote(() => session.headers, net);
	const keys = accountKeys();
	const input = { userId, api, keys, bundle: device };
	let marker: Marker | null = null;
	const actions = memoryStore();
	const steps: Progress[] = [];
	const parts = async (over: Partial<OnParts> = {}) =>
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
			phoneZone: () => "Asia/Tokyo",
			holdsForeignKeys: () => false,
			actions,
			onProgress: (p) => void steps.push(p),
			signal: new AbortController().signal,
			...over,
		}) satisfies OnParts;
	return {
		bobId: full?.ledger.bobId,
		userId,
		/** The person signed in again. */
		async signInAgain() {
			session.headers = { ...(await asMobile(userId)), ...ipFor(++worlds) };
		},
		net,
		input,
		steps,
		parts,
		actions,
		marker: () => marker,
		on: async (over?: Partial<OnParts>): Promise<TurnResult> =>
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

		// What is in the vault already is not sent again, but for its head: a run
		// that ended has given up its period, and the next one is of its own.
		const written: number[] = [];
		w.net.before = async (request) => {
			if (!request.url.endsWith("/vault/writes")) return;
			const { writes } = await request.clone().json();
			written.push(writes.length);
		};
		w.steps.length = 0;
		const from = Date.now();
		expect(await w.on()).toEqual({ ok: true });
		console.log("turn-on, already uploaded:", Date.now() - from, "ms");
		expect(written).toEqual([1]);
		expect(await stateOf(w.userId)).toBe("ON");
		expect([...new Set(w.steps.map((s) => s.step))]).toEqual([
			"checking",
			"reading",
			"sealing",
			"verifying",
			"finishing",
		]);
	}, 300_000);

	it("refuses, and names the answers, unless every one from the sealed copy equals the server's", async () => {
		const w = await world();
		const { handlers } = device;
		const asked = new Set<string>();
		const host = await hostFor({
			...w.input,
			bundle: {
				...device,
				handlers: {
					...handlers,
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

	it("an account with no setting left at its default turns on: the phone answers with the person's own", async () => {
		for (const name of Object.keys(GENERAL_SETTINGS_SELECT))
			expect(LEFT_AS_THEY_ARE).not.toHaveProperty(name);
		const w = await world({ before: noDefaultLeft });
		expect(await w.on()).toEqual({ ok: true });
	}, 240_000);

	it("an account with no budget and no entries turns on too", async () => {
		// Already tomorrow on this phone, and still today where the server reads
		// the days of an account that never said a zone.
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date().setUTCHours(20, 0, 0, 0),
		});
		try {
			const w = await world({ bare: true });
			expect(await zoneOf(w.userId)).toBeNull();
			expect(await w.on()).toEqual({ ok: true });
			expect(await zoneOf(w.userId)).toBe("Asia/Tokyo");
			await openTransactionsEnded();
			// Another phone, wherever it is, reads the days where this one did.
			const other = await openPhone(w.input);
			expect((await other.store.sync()).status).toBe("ok");
			expect(other.host.timeZone()).toBe("Asia/Tokyo");
		} finally {
			vi.useRealTimers();
		}
	}, 240_000);

	it("an account of a few weeks turns on, though the phone asks for each figure seconds after the server answered", async () => {
		const zone = "America/Argentina/Buenos_Aires";
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date().setUTCHours(15, 0, 0, 0),
		});
		try {
			// 45 days ago, as the app stores a day: at midnight there (UTC-3).
			const first = new Date();
			first.setUTCDate(first.getUTCDate() - 45);
			first.setUTCHours(3, 0, 0, 0);
			const w = await world({
				bare: true,
				before: async (userId) => {
					await adminDb.user.update({
						where: { id: userId },
						data: {
							homeCurrency: "ARS",
							timeZone: zone,
							defaultRateTypes: { ARS: "blue" },
						},
					});
					const row = {
						userId,
						date: first,
						status: "FINALIZED" as const,
						pricingSource: "MANUAL" as const,
					};
					await fixtureDb.expense.createMany({
						data: [
							{
								...row,
								title: "Rent",
								amount: 60_000,
								currency: "ARS",
								exchangeRate: 1500,
								amountInUSD: 40,
							},
							// Booked at blue: 20 * 1,500 = 30,000.
							{
								...row,
								title: "Books",
								amount: 20,
								currency: "USD",
								exchangeRate: 1,
								amountInUSD: 20,
								rateType: "blue",
								homeCurrency: "ARS",
								homeRate: 1500,
								homeAmount: 30_000,
							},
						],
					});
					await fixtureDb.assetAccount.create({
						data: {
							userId,
							name: "Savings",
							type: "CASH",
							currency: "ARS",
							balance: 182_621.25,
							isLiquid: true,
						},
					});
				},
			});
			w.net.after = () => vi.setSystemTime(Date.now() + 5000);
			const { accounts } = w.input.api;
			const runway = await accounts.runway({});
			const summary = await accounts.summary();
			expect(await w.on()).toEqual({ ok: true });
			// 90,000 in 45 days, and a month has 30.436875: 60,873.75 a month, of
			// which 182,621.25 is three.
			const monthly = { minor: 6_087_375, currency: "ARS" };
			expect(runway.averageMonthlySpend).toEqual(monthly);
			expect(summary.runway).toEqual({ months: 3, monthly });
			expect(await stateOf(w.userId)).toBe("ON");
		} finally {
			vi.useRealTimers();
		}
	}, 240_000);

	it("the phone is in its period from the commit on, though the server gives it no head, and goes on in it", async () => {
		const w = await world({ bare: true });
		expect(await holdsPeriod(w.actions)).toBe(false);
		expect(await w.on()).toEqual({ ok: true });
		expect(await holdsPeriod(w.actions)).toBe(true);
		await openTransactionsEnded();
		const store = await openProtectedStore({
			...(await hostFor(w.input)),
			cache: memoryStore(),
			actions: w.actions,
		});
		const begun = await store.period.known();
		expect(begun?.head).toBeGreaterThan(0);
		// The first pull finds that very period, and takes the head as the next one.
		expect((await store.sync()).status).toBe("ok");
		expect(await store.issues()).toEqual([]);
		expect(await store.period.known()).toEqual(begun);
	}, 240_000);

	it("a phone that is set to an offset turns on too, and saves a place that has it", async () => {
		const w = await world({ bare: true });
		expect(await w.on({ phoneZone: () => "GMT+03:00" })).toEqual({ ok: true });
		expect(await zoneOf(w.userId)).toBe("Asia/Riyadh");
	}, 240_000);

	it("says that it is the phone's time zone when no place has its offset, and saves nothing", async () => {
		const w = await world({ bare: true });
		expect(await w.on({ phoneZone: () => "GMT+08:45" })).toEqual({
			ok: false,
			reason: "time_zone",
		});
		expect(await zoneOf(w.userId)).toBeNull();
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(w.marker()).toBeNull();
		// A server that cannot answer is not the time zone's fault.
		w.net.before = (request) => {
			if (request.url.endsWith("/settings"))
				throw new TypeError("Network request failed");
		};
		expect(await w.on()).toEqual({ ok: false, reason: "offline" });
	}, 240_000);

	it.each<[string, (userId: string) => Promise<unknown>]>([
		[
			"no budget and a row of every other kind",
			async (userId) => {
				await adminDb.budgetBook.deleteMany({ where: { createdById: userId } });
				// From the budgets of before, the first look would make one again.
				await adminDb.budget.deleteMany({ where: { userId } });
			},
		],
		[
			"every debt closed",
			(userId) =>
				adminDb.assetAccount.updateMany({
					where: { userId, type: { in: DEBTS } },
					data: { closedAt: new Date() },
				}),
		],
		[
			"every envelope archived, every draft applied and every recurring item stopped",
			async (userId) => {
				const book = { createdById: userId };
				await adminDb.envelope.updateMany({
					where: { book },
					data: { archivedAt: new Date() },
				});
				await adminDb.budgetDraft.updateMany({
					where: { book },
					data: { status: "APPLIED", appliedAt: new Date() },
				});
				await adminDb.recurringTemplate.updateMany({
					where: { userId },
					data: { isActive: false },
				});
			},
		],
	])(
		"an account with %s turns on too",
		async (what, before) => {
			const w = await world({ before });
			const debts = { userId: w.userId, type: { in: DEBTS } };
			expect(
				await adminDb.assetAccount.count({ where: debts }),
			).toBeGreaterThan(0);
			// A look at the budget makes one of older rows, if there are any.
			await w.input.api.budget.month({});
			const books = await adminDb.budgetBook.count({
				where: { createdById: w.userId },
			});
			expect(books).toBe(what.startsWith("no budget") ? 0 : 1);
			expect(await w.on()).toEqual({ ok: true });
		},
		240_000,
	);

	it.each([
		["budget.history", { code: "internal", status: 500 }],
		// Rightly refused only for a row that Activity leaves out.
		["expenses.row", { code: "not_found", status: 404 }],
	])(
		"two failures are not equal figures: %s failing on both sides is named",
		async (broken, error) => {
			const w = await world();
			const { handlers } = device;
			const host = await hostFor({
				...w.input,
				bundle: {
					...device,
					handlers: {
						...handlers,
						run: async (db, call) =>
							call.route.join(".") === broken
								? { ok: false, error }
								: handlers.run(db, call),
					},
				},
			});
			const api = clientOver(async (path, input, options) => {
				if (path.join(".") === broken)
					throw Object.assign(new Error("x"), error);
				return callOn(w.input.api)(path, input, options);
			});
			expect(await w.on({ host, api })).toEqual({
				ok: false,
				reason: "figures_differ",
				detail: broken,
			});
			expect(await stateOf(w.userId)).toBe("OFF");
		},
		240_000,
	);

	it("asks a differing answer once more, because a rate may come in between two answers", async () => {
		const w = await world();
		const { handlers } = device;
		let lies = 1;
		const host = await hostFor({
			...w.input,
			bundle: {
				...device,
				handlers: {
					...handlers,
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

	it("another phone turned it on first: that one's session ends and its next try ends well; over the same session, the first does", async () => {
		const w = await world();
		const other = { ...(await asMobile(w.userId)), ...ipFor(++worlds) };
		const theirApi = remote(() => other);
		const theirs = async () =>
			turnOn(
				await w.parts({
					api: theirApi,
					host: await hostFor({ ...w.input, api: theirApi }),
					marker: { get: async () => null, set: async () => undefined },
				}),
			);
		let turned: TurnResult | undefined;
		w.net.before = async (request) => {
			if (request.url.endsWith("/me/protection/on") && !turned)
				turned = await theirs();
		};
		const cut = await w.on();
		expect(turned).toEqual({ ok: true });
		// Signed out by it: the app goes to sign-in, and nothing is said of a budget.
		expect(cut).toEqual({
			ok: false,
			reason: "failed",
			detail: "unauthenticated",
		});
		expect(w.marker()).toBeNull();
		await w.signInAgain();
		w.net.sent.length = 0;
		expect(await w.on()).toEqual({ ok: true });
		expect(w.net.sent).toEqual(["GET /api/v1/me"]);

		// The same with one session on both, as after a restored backup: conflict.
		const twin = await world();
		let first: TurnResult | undefined;
		twin.net.before = async (request) => {
			if (!request.url.endsWith("/me/protection/on") || first) return;
			first = { ok: false, reason: "failed" };
			first = await twin.on({
				marker: { get: async () => null, set: async () => undefined },
			});
		};
		expect(await twin.on()).toEqual({ ok: true });
		expect(first).toEqual({ ok: true });
		expect(await stateOf(twin.userId)).toBe("ON");
	}, 300_000);

	it("P36: refuses with unsent changes, without keys, and says what else stands in the way", async () => {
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
		// Nothing but who it is was asked for either.
		expect(new Set(w.net.sent)).toEqual(new Set(["GET /api/v1/me"]));
		expect(await w.on({ authKey: "A".repeat(43) })).toEqual({
			ok: false,
			reason: "password",
		});
		expect(await w.on()).toEqual({ ok: false, reason: "no_recovery_key" });
		expect(await stateOf(w.userId)).toBe("OFF");
	}, 240_000);

	it("names the expenses under someone else's category, interest that moved money among them, and goes on once each has one of the person's own", async () => {
		const w = await world();
		const { bobId, userId } = w;
		const { api } = w.input;
		const his = await fixtureDb.category.create({
			data: { name: "Bob's fees", color: "red", userId: bobId as string },
		});
		// The pesos in cash: the amounts below have centavos, which the ledger's
		// yen account does not take.
		const account = await adminDb.assetAccount.findFirstOrThrow({
			where: { userId, type: "CASH", currency: "ARS" },
		});
		// What a debt payment made of its interest while it still took a "Fees"
		// that a shared expense showed: from the budget, and from outside it.
		const rows = await Promise.all(
			(["STANDARD", "NOT_SPENDING"] as const).map(async (entryKind) => {
				const id = randomUUID();
				await api.transfers.create({
					id,
					fromAccountId: account.id,
					toAccountId: null,
					toCurrency: account.currency,
					fromAmount: "100",
					fee: { amount: "12.34", accountId: account.id },
					date: "2026-11-05",
				});
				const { feeExpenseId } = await adminDb.transfer.findUniqueOrThrow({
					where: { id },
				});
				await adminDb.expense.update({
					where: { id: feeExpenseId as string },
					data: { categoryId: his.id, entryKind },
				});
				return feeExpenseId as string;
			}),
		);
		const refused = await w.on();
		expect(refused).toMatchObject({ ok: false, reason: "rows_invalid" });
		expect((refused as { rows: { id: string }[] }).rows).toEqual(
			expect.arrayContaining(rows.map((id) => ({ table: "Expense", id }))),
		);
		const own = (await api.entry.catalog()).categories;
		expect(own.map((c) => c.id)).not.toContain(his.id);
		for (const id of rows) {
			const e = await api.expenses.get({ id });
			expect(e.categoryId).toBe(his.id);
			// As the composer saves it.
			await api.expenses.update({
				id,
				title: e.title,
				amount: "12.34",
				currency: e.amount.currency,
				date: e.date,
				categoryId: own[0]?.id,
				excludeFromAnalytics: e.excludeFromAnalytics,
			});
		}
		expect(await w.on()).toEqual({ ok: true });
	}, 240_000);

	it("ends once, and not as offline or as something to try again, when a row of someone else names one of the person's", async () => {
		const w = await world();
		const { categoryId } = await adminDb.expense.findFirstOrThrow({
			where: { userId: w.userId, categoryId: { not: null } },
			select: { categoryId: true },
		});
		const theirs = await fixtureDb.expense.create({
			data: {
				userId: w.bobId as string,
				title: "Theirs",
				amount: 1,
				currency: "USD",
				exchangeRate: 1,
				amountInUSD: 1,
				date: new Date(),
				pricingSource: "MANUAL",
				categoryId,
			},
			select: { id: true },
		});
		expect(await w.on()).toEqual({ ok: false, reason: "rows_invalid" });
		expect(
			w.net.sent.filter((r) => r.endsWith("/me/protection/on")),
		).toHaveLength(1);
		expect(w.marker()).toBeNull();
		expect(await stateOf(w.userId)).toBe("OFF");
		await adminDb.expense.delete({ where: { id: theirs.id } });
		expect(await w.on()).toEqual({ ok: true });
	}, 240_000);

	it("says when a budget shared with someone else stands in the way", async () => {
		const w = await world();
		const bobId = w.bobId as string;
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
			reason: "shared_budget",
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

describe("turning off, and the export", () => {
	/** The server's answer to each of these, as an ordinary client gets it. */
	async function answersOf(
		w: Awaited<ReturnType<typeof world>>,
		reads: readonly Read[],
	) {
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		const answers = new Map<string, unknown>();
		for (const { route, input, leaveOut = [] } of reads) {
			const answer = await callOn(w.input.api)(route.split("."), input, {
				context: {},
			}).then(
				(value) => ({ value }),
				(error: { code?: string }) => ({ refused: error.code }),
			);
			const { value } = answer as { value?: Record<string, unknown> };
			for (const field of leaveOut) delete value?.[field];
			answers.set(`${route} ${JSON.stringify(input) ?? ""}`, answer);
		}
		return answers;
	}
	/** What the server answers whether protection is on or not: each person's balance, each project's total. */
	async function sharedReads(
		w: Awaited<ReturnType<typeof world>>,
	): Promise<Read[]> {
		const { api } = w.input;
		const people = await api.people.list({});
		const projects = await api.projects.list({});
		const found = (value: unknown, is: (row: object) => boolean) => {
			const rows = new Map<string, Record<string, unknown>>();
			JSON.stringify(value, (_key, v) => {
				if (v && typeof v === "object" && "id" in v && is(v))
					rows.set(String(v.id), v);
				return v;
			});
			return [...rows.values()];
		};
		return [
			{ route: "people.list", input: {} },
			{ route: "projects.list", input: {} },
			...found(people, (r) => "type" in r).map(({ type, id }) => ({
				route: "people.get",
				input: { type, id },
			})),
			...found(projects, () => true).map(({ id }) => ({
				route: "projects.summary",
				input: { id },
			})),
		];
	}

	/** Protected, with a phone that pulled it. */
	async function on() {
		const w = await world();
		// The first look makes the person's default income categories, closes and
		// freezes: a turn-on cut off after it leaves what the next one seals.
		w.net.before = (request) => {
			if (request.url.includes("/vault/writes"))
				throw new TypeError("Network request failed");
		};
		expect(await w.on()).toMatchObject({ reason: "offline" });
		w.net.before = undefined;
		const rows = await rowsOnServer(w);
		const before = {
			rows,
			// With the person's own client, as the routes read it: only that opens sealed text.
			export: await exportAccountZip(
				createUserScopedDb(w.userId),
				w.userId,
				PROFILE.timeZone ?? undefined,
			),
		};
		expect(await w.on()).toEqual({ ok: true });
		// The feed gives a write once every older transaction has ended.
		await openTransactionsEnded();
		const phone = await openPhone(w.input);
		expect((await phone.store.sync()).status).toBe("ok");
		const offParts = async (
			over: Partial<OffParts>,
			from: typeof phone,
		): Promise<OffParts> => ({
			// As the app calls it: through the client of a protected account.
			...(await w.parts({
				api: protectedClient(w.input.api, from.store, {
					...stamps,
					now: () => new Date(),
				}),
			})),
			store: from.store,
			scope: w.userId,
			staged: stagedMarkOf(from.actions),
			isAppCurrent: async () => true,
			...over,
		});
		const off = async (over: Partial<OffParts> = {}, from = phone) =>
			turnOff({
				...(await offParts(over, from)),
				confirmed: () => confirmedIn(from.host, from.cache),
			});
		return {
			...w,
			before,
			phone,
			off,
			settle: async (from = phone) => settleOff(await offParts({}, from)),
			clean: async (from = phone) => dropLeftStaged(await offParts({}, from)),
		};
	}
	const staged = (userId: string) =>
		adminDb.protectionRestoreRow.count({ where: { userId } });
	const textOf = async (zip: Buffer | string) => {
		const files = await JSZip.loadAsync(zip, {
			base64: typeof zip === "string",
			checkCRC32: true,
		});
		return Object.fromEntries(
			await Promise.all(
				Object.values(files.files)
					.filter((f) => !f.dir)
					.map(
						async (f): Promise<[string, string]> => [
							f.name,
							await f.async("string"),
						],
					),
			),
		);
	};

	it("P45: the export made on the phone holds what the server's held, file by file", async () => {
		const w = await on();
		const outcome = await w.phone.store.read({
			route: ["phone", "export"],
			input: undefined,
		});
		if (!outcome.ok) throw new Error(outcome.error.code);
		const { base64, filename } = outcome.value as {
			base64: string;
			filename: string;
		};
		expect(filename).toBe(w.before.export.filename);
		const mine = await textOf(base64);
		const {
			"user_profile.csv": profile,
			// Kept in the clear on the server, so no phone holds them.
			"invite_codes.csv": _codes,
			"notification_preferences.csv": _notices,
			...theirs
		} = await textOf(w.before.export.bytes);
		const { "user_profile.csv": myProfile, ...files } = mine;
		expect(Object.keys(files).sort()).toEqual(Object.keys(theirs).sort());
		// The server's queries leave some orders open.
		const lines = (csv = "") => csv.split("\n").sort();
		for (const name of Object.keys(theirs))
			expect(lines(files[name]), name).toEqual(lines(theirs[name]));
		// The address and the role stay on the server too.
		const [header, values] = [profile, myProfile].map((csv) =>
			(csv ?? "").split("\n"),
		);
		expect(values?.[0]).toBe(header?.[0]);
		expect(values?.[1]).toContain(w.userId);
		expect(mine["expenses.csv"]?.split("\n").length).toBeGreaterThan(60);
	}, 240_000);

	it.each(["/sync/shared-rows", "/rates/daily", "/vault/changes"])(
		"waits, and does not say offline, when the request limit is used up at %s",
		async (path) => {
			const w = await on();
			let isUsedUp = false;
			w.net.before = async (request) => {
				if (isUsedUp || !request.url.includes(path)) return;
				isUsedUp = true;
				await adminDb.$executeRaw`UPDATE "api_rate_limit" SET "count" = 300 WHERE "key" LIKE 'tok:%'`;
			};
			expect(await w.off()).toEqual({ ok: true });
			expect(isUsedUp).toBe(true);
		},
		240_000,
	);

	it("P41: every figure is after turning off what it was before turning on, and people and projects are the same in between", async () => {
		const w = await on();
		const own = personalReads(w.before.rows as never, Date.now(), "UTC");
		expect(await w.off()).toEqual({ ok: true });
		// This account's figures, asked while it is an ordinary one.
		const shared = await sharedReads(w);
		const [mine, theirs] = [
			await answersOf(w, own),
			await answersOf(w, shared),
		];

		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		const marker = { get: async () => null, set: async () => undefined };
		expect(await w.on({ marker })).toEqual({ ok: true });
		// Which category a shared cost has is the person's own, and sealed now.
		const amounts = (answers: Map<string, unknown>) =>
			JSON.parse(
				JSON.stringify([...answers], (key, value) =>
					/category/i.test(key) ? undefined : value,
				),
			);
		expect(amounts(await answersOf(w, shared))).toEqual(amounts(theirs));
		await openTransactionsEnded();
		const phone = await openPhone(w.input);
		expect((await phone.store.sync()).status).toBe("ok");
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.off({ marker }, phone)).toEqual({ ok: true });
		expect(await answersOf(w, shared)).toEqual(theirs);
		const after = await answersOf(w, own);
		for (const [asked, answer] of mine)
			expect(after.get(asked), asked).toEqual(answer);

		const routes = (reads: Read[]) => new Set(reads.map((r) => r.route));
		expect(routes(shared)).toEqual(
			new Set([
				"people.list",
				"projects.list",
				"people.get",
				"projects.summary",
			]),
		);
		expect(
			[...mine.values()].filter((a) => "value" in (a as object)).length,
		).toBeGreaterThan(60);
	}, 400_000);

	it("gives the server every row back as it was, and this phone's later write with them", async () => {
		const w = await on();
		// Settled first: the first look after turning on may freeze or close.
		const made = await w.phone.store.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: {
				title: "Made while protected",
				amount: "10",
				currency: "ARS",
				date: "2026-12-01",
			},
			at: new Date().toISOString(),
			seed: "s".repeat(43),
		});
		expect(made.ok).toBe(true);
		w.steps.length = 0;
		expect(await w.off()).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("OFF");
		// The phone is in Tokyo; the account had a zone and keeps it.
		expect(await zoneOf(w.userId)).toBe(PROFILE.timeZone);
		expect(w.marker()?.flow).toBe("off");
		expect(await staged(w.userId)).toBe(0);
		expect(
			await adminDb.vaultRecord.count({ where: { userId: w.userId } }),
		).toBe(0);
		const byKey = (rows: unknown[]) =>
			new Map(
				(rows as { table: string; row: Record<string, unknown> }[]).map((r) => [
					`${r.table} ${r.row.id ?? r.row.expenseId}`,
					r,
				]),
			);
		const now = byKey(await rowsOnServer(w));
		for (const [key, row] of byKey(w.before.rows))
			expect(now.get(key), key).toEqual(row);
		const added = [...now.values()].filter(
			(r) =>
				(r as { row: { title?: string } }).row.title === "Made while protected",
		);
		expect(added).toHaveLength(1);
		expect([...new Set(w.steps.map((s) => s.step))]).toEqual([
			"checking",
			"reading",
			"finishing",
		]);
	}, 240_000);

	it("one that stops leaves protection on and nothing staged; so do a wrong password and a write that was not sent", async () => {
		const w = await on();
		const refused = async (over: Partial<OnParts>, result: object) => {
			expect(await w.off(over)).toEqual({ ok: false, ...result });
			expect(await stateOf(w.userId)).toBe("ON");
			expect(await staged(w.userId)).toBe(0);
			expect(w.marker()).toBeNull();
		};
		const stop = new AbortController();
		await refused(
			{
				signal: stop.signal,
				onProgress: ({ step, done }) =>
					step === "reading" && done > 0 && stop.abort(),
			},
			{ reason: "failed", detail: "stopped" },
		);
		await refused({ authKey: "A".repeat(43) }, { reason: "password" });
		await refused({ authKey: null }, { reason: "password" });
		await refused({ unsent: async () => 1 }, { reason: "unsent_changes" });
	}, 240_000);

	/** Damages one record in the vault, as a broken disk or a server that meddles would. */
	async function damaged() {
		const w = await on();
		await adminDb.$executeRaw`
			UPDATE "vault_record" SET "version" = "version" + 1,
				"ciphertext" = set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
			WHERE "id" = (SELECT "id" FROM "vault_record" WHERE "userId" = ${w.userId} ORDER BY "id" LIMIT 1)
			  AND "userId" = ${w.userId}`;
		await openTransactionsEnded();
		return w;
	}
	const giveUpAll = async (phone: Awaited<ReturnType<typeof openPhone>>) => {
		// A sync that looks at everything again may list it once more.
		for (let round = 0; round < 5; round++) {
			const issues = await phone.store.issues();
			for (const issue of issues) {
				if ("discarding" in issue && issue.discarding === "refused") continue;
				await phone.store.discard(issue.id, issue.kind);
			}
			const { status } = await phone.store.sync();
			if (status === "ok" && issues.length === 0) return;
		}
	};

	it("a damaged record keeps protection on, and a phone that has a good copy never turns it off without that one", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		expect(await w.off({}, fresh)).toMatchObject({ reason: "sync_issues" });
		expect(await stateOf(w.userId)).toBe("ON");
		expect(await staged(w.userId)).toBe(0);

		await w.phone.store.sync();
		await giveUpAll(w.phone);
		// Whether it goes through depends on the record being put back; that no
		// row is missing when it does, on nothing.
		if ((await w.off()).ok)
			expect(await rowsOnServer(w)).toHaveLength(w.before.rows.length);
		else expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("a damaged record that was given up on a phone without a good copy: no turn-off over a head that still counts it", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		await giveUpAll(fresh);
		// The reason too: a refusal for a passing one would look like the fix.
		expect(await w.off({}, fresh)).toMatchObject({
			ok: false,
			reason: "records_lost",
		});
	}, 300_000);

	it("once a phone with a good copy has put such a record back, a turn-off gives the server every row", async () => {
		const w = await damaged();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		await giveUpAll(fresh);
		await w.phone.store.sync();
		await giveUpAll(w.phone);
		await giveUpAll(fresh);
		expect(await w.off({}, fresh)).toEqual({ ok: true });
		await w.signInAgain();
		expect(await rowsOnServer(w)).toHaveLength(w.before.rows.length);
		// And that is what the receipt says to the phone that put it back.
		const { receipts } = await w.input.api.protection.state();
		expect(await w.phone.store.period.fits(receipts)).toBe(true);
	}, 300_000);

	type Broken = "record" | "withheld" | "head";
	/** Breaks the vault that way; answers how many expenses the export of a phone has, or why there is none. */
	async function brokenVault(broken: Broken) {
		const w = await on();
		const exportOf = async (phone: typeof w.phone) => {
			for (let i = 0; i < 4; i++)
				if ((await phone.store.sync()).status === "ok") break;
			const outcome = await phone.store.read({
				route: ["phone", "export"],
				input: undefined,
			});
			if (!outcome.ok) return outcome.error.code;
			const files = await textOf((outcome.value as { base64: string }).base64);
			return files["expenses.csv"]?.trim().split("\n").length;
		};
		const whole = Number(await exportOf(w.phone));
		const vault = JSON.parse((await w.phone.actions.get("vault")) ?? "{}");
		const expense = (await w.phone.cache.entries("record:")).find(
			([, held]) => {
				const { table, row } = JSON.parse(held).p ?? {};
				return table === "Expense" && !row.isAmortizedChild;
			},
		);
		const id = broken === "head" ? vault.head : expense?.[0].slice(7);
		if (broken === "withheld")
			await adminDb.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${w.userId} AND "id" = ${id}`;
		else
			await adminDb.$executeRaw`
				UPDATE "vault_record" SET "version" = "version" + 1,
					"ciphertext" = set_byte("ciphertext", length("ciphertext") - 1, 255 - get_byte("ciphertext", length("ciphertext") - 1))
				WHERE "id" = ${id} AND "userId" = ${w.userId}`;
		await openTransactionsEnded();
		return { ...w, whole, exportOf };
	}

	it.each(["record", "withheld", "head"] as const)(
		"the export of a phone that had everything still has everything: a broken vault (%s)",
		async (broken) => {
			const w = await brokenVault(broken);
			expect(w.whole).toBeGreaterThan(60);
			expect(await w.exportOf(w.phone)).toBe(w.whole);
		},
		300_000,
	);

	it.each(["record", "withheld"] as const)(
		"the export of a new phone has all but the one it never got: a broken vault (%s)",
		async (broken) => {
			const w = await brokenVault(broken);
			expect(await w.exportOf(await openPhone(w.input))).toBe(w.whole - 1);
		},
		300_000,
	);

	it("the export of a new phone that cannot read the head has the records it got", async () => {
		const w = await brokenVault("head");
		expect(await w.exportOf(await openPhone(w.input))).toBe(w.whole);
	}, 300_000);

	it("another phone turned it off first: ends well, and never drops what only this one has", async () => {
		const w = await on();
		const other = await openPhone(w.input);
		await other.store.sync();
		let first: TurnResult | undefined;
		w.net.before = async (request) => {
			if (!request.url.endsWith("/me/protection/off") || first) return;
			first = { ok: false, reason: "failed" };
			first = await w.off(
				{ marker: { get: async () => null, set: async () => undefined } },
				other,
			);
		};
		expect(await w.off()).toEqual({ ok: true });
		expect(first).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("OFF");

		// A third phone, signed in again since, with a write nobody else has.
		await w.signInAgain();
		expect(await w.off({ unsent: async () => 1 })).toEqual({
			ok: false,
			reason: "unsent_changes",
		});
		expect(await w.off({ authKey: null })).toEqual({
			ok: false,
			reason: "password",
		});
		expect(await w.off()).toEqual({ ok: true });
	}, 300_000);

	it("a server restored from before protection was on says OFF and has nothing: the phone gives up nothing", async () => {
		const w = await on();
		await adminDb.vaultRecord.deleteMany({ where: { userId: w.userId } });
		await adminDb.user.update({
			where: { id: w.userId },
			data: { protectionState: "OFF" },
		});
		expect(await adminDb.expense.count({ where: { userId: w.userId } })).toBe(
			0,
		);
		expect(await w.off()).toEqual({ ok: false, reason: "server_incomplete" });
		expect(await w.settle()).toBeNull();
	}, 240_000);

	/** Loses the commit's request, or only its answer, and the connection with it. */
	function cut(net: Net, lost: "request" | "answer") {
		let late: Request | undefined;
		const isCommit = (r: Request) => r.url.endsWith("/me/protection/off");
		net.before = (request) => {
			if (lost === "request" && isCommit(request)) late ??= request.clone();
			if (late) throw new TypeError("Network request failed");
		};
		net.after = (request) => {
			if (!isCommit(request)) return;
			late = request;
			throw new TypeError("Network request failed");
		};
		return {
			online() {
				net.before = undefined;
				net.after = undefined;
			},
			/** The request that was lost reaches the server after all. */
			arrives: () => handleV1Request((late as Request).clone()),
		};
	}
	const write = (phone: Awaited<ReturnType<typeof openPhone>>, title: string) =>
		phone.store.write({
			key: randomUUID(),
			route: ["expenses", "create"],
			input: { title, amount: "10", currency: "ARS", date: "2026-12-01" },
			at: new Date().toISOString(),
			seed: "s".repeat(43),
		});

	it("a commit that never arrived: the phone goes on once the head is raised, and the old commit is refused when it comes late", async () => {
		const w = await on();
		const connection = cut(w.net, "request");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(w.marker()?.sent).toBeDefined();
		expect(await w.settle()).toBeNull();
		connection.online();
		expect(await w.settle()).toBe("on");

		expect((await write(w.phone, "After it")).ok).toBe(true);
		expect((await w.phone.store.sync()).status).toBe("ok");
		const late = await connection.arrives();
		expect(late.status).toBe(409);
		expect(await late.json()).toMatchObject({
			code: "protection_rows_changed",
		});
		expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("a commit whose answer was lost: the phone that sent it follows, and so does a second one", async () => {
		const w = await on();
		const second = await openPhone(w.input);
		await second.store.sync();
		const connection = cut(w.net, "answer");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await w.settle()).toBe("off");
		await w.signInAgain();
		expect(await w.off({}, second)).toEqual({ ok: true });
	}, 300_000);

	it("a connection lost while the rows go back leaves none of them on the server once it is there again", async () => {
		const w = await on();
		let pages = 0;
		w.net.before = (request) => {
			if (request.url.endsWith("/protection/off/rows")) pages++;
			// What was left before is asked away first, then one page gets there.
			if (pages > 2) throw new TypeError("Network request failed");
		};
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		expect(await staged(w.userId)).toBeGreaterThan(0);
		await w.clean();
		expect(await staged(w.userId)).toBeGreaterThan(0);
		w.net.before = undefined;
		await w.clean();
		expect(await staged(w.userId)).toBe(0);
	}, 300_000);

	it("a commit whose answer was lost, and protection on again since: the phone goes on in the new vault only on its receipt", async () => {
		const w = await on();
		const connection = cut(w.net, "answer");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		expect(await stateOf(w.userId)).toBe("OFF");
		// The marker is this phone's; the one that turns it on has its own.
		const own = { get: async () => null, set: async () => undefined };
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on({ marker: own })).toEqual({ ok: true });
		await openTransactionsEnded();

		const receipts = await adminDb.protectionReceipt.findMany({
			where: { userId: w.userId },
		});
		await adminDb.protectionReceipt.deleteMany({ where: { userId: w.userId } });
		const rows = (await confirmedIn(w.phone.host, w.phone.cache)).rows.length;
		expect(await w.settle()).toBeNull();
		expect((await confirmedIn(w.phone.host, w.phone.cache)).rows).toHaveLength(
			rows,
		);
		await adminDb.protectionReceipt.createMany({ data: receipts });
		expect(await w.settle()).toBe("on");
		let status = "";
		for (let i = 0; i < 5 && status !== "ok"; i++)
			({ status } = await w.phone.store.sync());
		expect(status).toBe("ok");
		expect((await write(w.phone, "In the new period")).ok).toBe(true);
		expect((await w.phone.store.sync()).status).toBe("ok");
	}, 400_000);

	it("a second turn-off never forgets the first: its commit comes to nothing when it arrives late", async () => {
		const w = await on();
		const connection = cut(w.net, "request");
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		connection.online();
		// The second one gets as far as giving the rows back.
		w.net.before = (request) => {
			if (request.method === "POST" && request.url.endsWith("/off/rows"))
				throw new TypeError("Network request failed");
		};
		expect(await w.off()).toEqual({ ok: false, reason: "offline" });
		w.net.before = undefined;
		expect(w.marker()).toBeNull();
		expect((await write(w.phone, "In between")).ok).toBe(true);
		expect((await connection.arrives()).status).toBe(409);
		expect(await stateOf(w.userId)).toBe("ON");
	}, 300_000);

	it("off, on and off again while a phone was away: it holds its own changes, follows each period only on its receipt, and loses nothing", async () => {
		const w = await on();
		const away = await openPhone(w.input);
		await away.store.sync();
		expect((await write(away, "Made while away")).ok).toBe(true);
		const receipts = async () =>
			(await w.input.api.protection.state()).receipts;
		const titles = async (phone: typeof away) => {
			const outcome = await phone.store.read({
				route: ["expenses", "list"],
				input: { limit: 200, filter: "range=all" },
			});
			return outcome.ok
				? (outcome.value as { items: { title: string }[] }).items.map(
						(e) => e.title,
					)
				: [];
		};
		const before = (await titles(away)).length;

		expect(await w.off()).toEqual({ ok: true });
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
		await openTransactionsEnded();
		// ON, but of another period: nothing goes in or out before the proof.
		expect(await away.store.sync()).toMatchObject({ otherPeriod: true });
		expect(await titles(away)).toHaveLength(before);
		expect(await away.store.period.startOver([])).toBe(false);
		expect(await titles(away)).toHaveLength(before);

		const later = await openPhone(w.input);
		await later.store.sync();
		expect(await w.off({}, later)).toEqual({ ok: true });
		// OFF again: the receipt of its own period is still there, among others.
		const given = await receipts();
		expect(given).toHaveLength(2);
		expect(await away.store.period.fits(given)).toBe(true);
		expect(await away.store.period.fits(given.slice(0, 1))).toBe(false);

		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
		await openTransactionsEnded();
		expect(await away.store.period.startOver(await receipts())).toBe(true);
		let status = "";
		for (let i = 0; i < 5 && status !== "ok"; i++)
			({ status } = await away.store.sync());
		expect(status).toBe("ok");
		expect(await titles(away)).toHaveLength(before);
		expect(
			(await titles(away)).filter((t) => t === "Made while away"),
		).toHaveLength(1);
		await openTransactionsEnded();
		const fresh = await openPhone(w.input);
		await fresh.store.sync();
		expect(await titles(fresh)).toContain("Made while away");
	}, 400_000);
});
