/**
 * Turning protection on as the phone does it, end to end
 * (protection-switch-support.ts).
 */

import { randomUUID } from "node:crypto";
import { callOn, clientOver } from "@retrospend/api-client";
import { describe, expect, it, vi } from "vitest";
import { GENERAL_SETTINGS_SELECT } from "~/server/services/general-settings.service";
import { commitImport } from "~/server/services/import/commit.mutation";
import { forUser } from "~/server/services/preview";
import type { AssetType, Prisma } from "~prisma";
import schema from "../../../packages/device-db/src/model-schema.json";
import {
	memoryStore,
	openProtectedStore,
} from "../../../packages/device-sync/src";
import { holdsPeriod } from "../../../packages/device-sync/src/action-log";
import { adminDb, fixtureDb, openTransactionsEnded } from "../pg-harness";
import { hostFor, openPhone } from "./phone-kit";
import {
	device,
	rowsOnServer,
	stateOf,
	switchSuite,
	world,
	zoneOf,
} from "./protection-switch-support";

switchSuite();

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
		expect(await w.on()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "offline",
		});
		w.net.before = undefined;
		const before = await rowsOnServer(w);

		const cuts: [string, number][] = [
			["/sync/shared-rows", 1],
			["/budget/", 2],
			// The first call to the vault empties it.
			["/api/v1/vault", 1],
			["/vault/writes", 1],
			["/vault/changes", 1],
			["/expenses", 6],
		];
		for (const [path, count] of cuts) {
			offline(path, count);
			expect(await w.on(), path).toEqual({
				ok: false,
				nothingSent: true,
				reason: "offline",
			});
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
		).toEqual({
			ok: false,
			nothingSent: true,
			reason: "failed",
			detail: "stopped",
		});
		expect(await stateOf(w.userId)).toBe("OFF");
		expect(await rowsOnServer(w)).toEqual(before);

		// What the runs before left in the vault goes: this one sends all of its own.
		const written: number[] = [];
		w.net.before = async (request) => {
			if (!request.url.endsWith("/vault/writes")) return;
			const { writes } = await request.clone().json();
			written.push(writes.length);
		};
		w.steps.length = 0;
		const from = Date.now();
		expect(await w.on()).toEqual({ ok: true });
		console.log("turn-on, after others that stopped:", Date.now() - from, "ms");
		const { length } = before;
		expect(written.reduce((n, size) => n + size)).toBe(length + 1);
		expect(
			await adminDb.vaultRecord.count({ where: { userId: w.userId } }),
		).toBe(length + 1);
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

	/** Somebody in Buenos Aires with a Limits budget, one lunch and nothing else. */
	async function withLimits() {
		const w = await world({
			bare: true,
			before: (userId) =>
				adminDb.user.update({
					where: { id: userId },
					data: {
						homeCurrency: "ARS",
						timeZone: "America/Argentina/Buenos_Aires",
						defaultRateTypes: { ARS: "blue" },
					},
				}),
		});
		const { api } = w.input;
		await api.budget.setup({
			style: "LIMITS",
			groups: [],
			envelopes: [
				{
					key: "rest",
					name: "Everything else",
					groupKey: null,
					kind: "MONTHLY",
					isDefault: true,
				},
			],
		});
		await api.expenses.create({
			title: "Lunch",
			amount: "1500",
			currency: "ARS",
			date: "2026-11-20",
		});
		return w;
	}
	const newestFirst = (userId: string) =>
		fixtureDb.expense.findMany({
			where: { userId },
			orderBy: { date: "desc" },
		});

	it("an account that said how much it has right now turns on, though the newest row is that answer and has no title", async () => {
		const w = await withLimits();
		await w.input.api.budget.setStyle({
			id: randomUUID(),
			style: "EVERY_DOLLAR",
			haveNow: "3000000",
		});
		expect((await newestFirst(w.userId))[0]).toMatchObject({
			title: "",
			direction: "IN",
			entryKind: "ADJUSTMENT",
		});
		expect(await w.on()).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("ON");
	}, 240_000);

	it("an account with a goal that takes longer than months go turns on", async () => {
		const w = await withLimits();
		await w.input.api.budget.createEnvelope({
			id: randomUUID(),
			name: "Boat",
			groupId: null,
			kind: "SAVINGS",
			target: { kind: "SAVINGS", amount: "20000", monthly: "1" },
			categoryIds: [],
		});
		expect(await w.on()).toEqual({ ok: true });
		expect(await stateOf(w.userId)).toBe("ON");
	}, 240_000);

	it("an account whose newest rows have a title too long to ask about, or none, turns on", async () => {
		const w = await withLimits();
		const { userId } = w;
		// Each part's title ends in its number: longer than any the form takes.
		await w.input.api.expenses.create({
			title: "x".repeat(500),
			amount: "3000",
			currency: "ARS",
			date: "2026-12-01",
			amortizeOver: 12,
		});
		// A file's titles have no limit, and one of only control characters is empty.
		const { id: jobId } = await fixtureDb.importJob.create({
			data: {
				userId,
				status: "READY_FOR_REVIEW",
				type: "CSV",
				fileName: "bank.csv",
				fileSize: 3,
				fileType: "csv",
				transactions: [
					["\u0002", "2098-01-02"],
					["y".repeat(600), "2098-01-03"],
					["\u{1F355}", "2097-12-01"],
				].map(([title, date]) => ({
					title,
					amount: 10,
					currency: "ARS",
					date,
					exchangeRate: 1500,
					location: "",
					description: "",
					pricingSource: "IMPORT",
					category: "",
				})) as Prisma.InputJsonValue,
			},
		});
		await forUser(userId).apply(commitImport, {
			jobId,
			rows: [0, 1, 2].map((index) => ({
				index,
				keep: true,
				categoryId: null,
				kind: "expense" as const,
			})),
		});
		// A mistyped year, as a file could bring one in before it was refused.
		await adminDb.expense.updateMany({
			where: {
				userId,
				date: { gte: new Date("2097-11-30"), lt: new Date("2098-01-01") },
			},
			data: { date: new Date("0026-12-01T03:00:00.000Z") },
		});
		const titles = (await newestFirst(userId)).map((e) => e.title.length);
		expect(titles).toHaveLength(17);
		expect(titles.slice(0, 3)).toEqual([600, 0, 508]);
		expect(await w.on()).toEqual({ ok: true });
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
			nothingSent: true,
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
		expect(await w.on()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "offline",
		});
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
				nothingSent: true,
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
		expect(await w.on()).toEqual({
			ok: false,
			reason: "changed",
			detail: "stale",
		});
		expect(edits).toBe(3);
		expect(await stateOf(w.userId)).toBe("OFF");
		edits = 98;
		// Each commit proves the password, and the server takes five in a while.
		await adminDb.$executeRaw`DELETE FROM "api_rate_limit"`;
		expect(await w.on()).toEqual({ ok: true });
	}, 300_000);

	it("P36: refuses with unsent changes, without keys, and says what else stands in the way", async () => {
		const w = await world({ recovery: false });
		expect(await w.on({ unsent: async () => 1 })).toEqual({
			ok: false,
			nothingSent: true,
			reason: "unsent_changes",
		});
		const { keys: _, ...host } = await hostFor(w.input);
		expect(await w.on({ host: { ...host, keys: () => null } })).toEqual({
			ok: false,
			nothingSent: true,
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

	it("says that an import waits before it uploads anything, and goes on once that is discarded", async () => {
		const w = await world();
		const { id } = await fixtureDb.importJob.create({
			data: {
				userId: w.userId,
				status: "READY_FOR_REVIEW",
				type: "CSV",
				fileName: "bank.csv",
				fileSize: 3,
				fileType: "csv",
			},
		});
		expect(await w.on()).toEqual({
			ok: false,
			nothingSent: true,
			reason: "import_waiting",
		});
		expect(w.net.sent.filter((r) => r.includes("/vault/writes"))).toEqual([]);
		expect(await stateOf(w.userId)).toBe("OFF");
		await adminDb.importJob.update({
			where: { id },
			data: { status: "CANCELLED" },
		});
		expect(await w.on()).toEqual({ ok: true });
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
		).toEqual({
			ok: false,
			nothingSent: true,
			reason: "app_update",
			detail: "Pension",
		});
		expect(
			await newer((r) => {
				Object.assign(r.row, { newColumn: 1 });
			}),
		).toMatchObject({ ok: false, reason: "app_update" });
		expect(w.net.sent).not.toContain("POST /api/v1/vault/writes");
	}, 240_000);
});
