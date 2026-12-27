/**
 * An account that really turned protection on (every row exported, sealed,
 * uploaded and read back, then the commit, all through the real routes), with
 * a row in every sealed table, an ARS home and a budget, on its phones.
 *
 * - P33 asks every personal read before, of the server, and after, of a phone,
 *   and finds by search which of them count shared costs: a phone that is
 *   given none answers those differently.
 * - P32 uses every shared route the allowlist names through the phone's
 *   client, and looks at it from the other person's side as well.
 */
import { randomUUID } from "node:crypto";
import { callOn, type RetrospendClient } from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import { listContractRoutes } from "@retrospend/api-contract/common";
import { V1_ALLOWED } from "@retrospend/api-contract/protection-allowed";
import { placeOf } from "@retrospend/api-contract/protection-places";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import {
	asMobile,
	createTestUser,
} from "~/server/api/v1/core/__tests__/harness";
import { figures } from "~/server/figures/registry";
import {
	addKeys,
	CLOCK,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import { bundle } from "../../../packages/device-server/build";
import type * as Bundle from "../../../packages/device-server/src/bundle";
import { loadHere } from "../../../packages/device-server/test/phone";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "../parity/rates";
import { adminDb } from "../pg-harness";
import { endsWithProtectionOff } from "../protected-accounts";
import { onOneDay } from "./one-day";
import { forgetLimits, newDisk, phonesOf } from "./phones";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const { env: real } = await importOriginal<typeof import("~/env")>();
	return {
		env: new Proxy(real, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" || Reflect.get(target, key),
		}),
	};
});

const ZONE = "America/Argentina/Buenos_Aires";
let device: typeof Bundle;
let rates: RateSeed;
beforeAll(async () => {
	device = loadHere(await bundle());
	rates = await seedParityRates(30);
}, 120_000);
afterAll(async () => {
	vi.useRealTimers();
	await dropParityRates(rates);
	await cleanUpKeys();
});

/** A full account at blue, its keys made and protection still off. */
async function account() {
	const full = await fullAccount();
	// The seed moves the clock itself and sets it back to today when it is done.
	vi.useFakeTimers({ toFake: ["Date"], now: CLOCK });
	const { userId } = full.ledger;
	await adminDb.user.update({
		where: { id: userId },
		data: { defaultRateTypes: { ARS: "blue" } },
	});
	await addKeys(userId);
	const headers = { ...(await asMobile(userId)), "x-timezone": ZONE };
	return {
		full,
		userId,
		// Seeding meets a busy server on a loaded machine.
		phones: phonesOf({
			userId,
			headers,
			zone: ZONE,
			bundle: device,
			retriesBusy: true,
		}),
	};
}

// ── P33 ─────────────────────────────────────────────────────────────────────

type Call = [route: string, input?: object];
const RANGE = { from: "2026-05-01", to: "2026-10-14" };

/** Every read the phone answers, with what it is asked. */
async function readsOf({ ledger, links }: FullAccount): Promise<Call[]> {
	const { accountIds, categoryIds, envelopeIds, bobId } = ledger;
	const [categoryId = "", other = ""] = categoryIds;
	const [envelopeId = ""] = envelopeIds;
	const first = async (
		table: { findFirst(args: object): Promise<{ id: string } | null> },
		where: object,
	) => (await table.findFirst({ where, orderBy: { id: "asc" } }))?.id ?? "none";
	const templateId = ledger.templateIds[0] ?? "";
	const draftId = await first(adminDb.budgetDraft, {
		bookId: ledger.bookId,
	});
	const share = await adminDb.splitParticipant.findFirstOrThrow({
		where: {
			participantId: ledger.userId,
			transaction: { projectId: { not: null } },
		},
		orderBy: { id: "asc" },
		select: {
			transactionId: true,
			transaction: { select: { projectId: true } },
		},
	});
	const corrected = await adminDb.sharedTransaction.findFirstOrThrow({
		where: {
			correctsId: { not: null },
			splitParticipants: { some: { participantId: ledger.userId } },
		},
		orderBy: { id: "asc" },
	});
	const scope = {
		projectId: share.transaction.projectId ?? undefined,
		personId: `user:${bobId}`,
		accountId: accountIds[0],
		categoryId,
		month: "2026-09",
		envelopeId,
		entryId: `shared:${share.transactionId}`,
		recurringId: templateId,
		transactionId: share.transactionId,
	};
	const list = (filter: string): Call => [
		"expenses.list",
		{ limit: 100, filter },
	];
	return [
		["accounts.defaults"],
		["accounts.export"],
		...accountIds.map((id): Call => ["accounts.get", { id }]),
		["accounts.list", {}],
		["accounts.netWorth", { days: 365, changeDays: 30 }],
		["accounts.order"],
		["accounts.runway", {}],
		["accounts.summary"],
		["budget.afford", { amount: "100" }],
		["budget.bankCheck"],
		["budget.coverSources", { envelopeId }],
		["budget.draftOutcome", { draftId }],
		["budget.drafts", { kind: "WHAT_IF" }],
		["budget.fillFromTargets", {}],
		["budget.hiddenRows"],
		["budget.history", { limit: 100 }],
		["budget.interestEstimate", { liabilityId: accountIds[0] }],
		["budget.leftToSpend", {}],
		["budget.migration"],
		["budget.month", {}],
		["budget.month", { month: 202609 }],
		["budget.monthSummary", { month: 202609 }],
		["budget.owed"],
		["budget.pacing"],
		["budget.payoffPlan"],
		["budget.payoffProjection", { strategy: "SNOWBALL", extraMonthly: "50" }],
		["budget.planCost", {}],
		["budget.planFill", { source: "THIS_MONTH_SPENT" }],
		["budget.rules"],
		["budget.setupPreset", { style: "LIMITS" }],
		["budget.unroutedShares", {}],
		["budget.verdict", {}],
		["budget.welcomeBackState"],
		["budget.year", { year: 2026 }],
		["categories.get", { id: categoryId }],
		["categories.list", {}],
		[
			"currencies.convert",
			{ amount: "10", currency: "USD", direction: "toHome" },
		],
		["currencies.currencySpending", { currency: "USD" }],
		["currencies.rateSeries", { currency: "ARS", range: "1Y" }],
		["currencies.rateTable"],
		["entry.catalog"],
		["entry.defaultRateTypes"],
		[
			"entry.rateOptions",
			{ currency: "USD", date: "2026-10-10", amount: "12.5" },
		],
		[
			"expenses.duplicates",
			{ title: "x", amount: "1", currency: "ARS", date: "2026-10-10" },
		],
		["expenses.get", { id: ledger.expenseIds[0] }],
		list("range=all"),
		list(`cat=${categoryId}`),
		list(`cat=${other}`),
		["expenses.row", { id: `shared:${links.sharedId}` }],
		["expenses.titleSuggestions", { q: "a" }],
		["figures.firstDay"],
		["figures.glance"],
		["figures.insightsCashflow", RANGE],
		["figures.insightsMonths", { to: RANGE.to }],
		["figures.insightsSummary", { ...RANGE, compare: "true" }],
		["figures.insightsSummary", { ...RANGE, cat: categoryId }],
		["figures.insightsYtd", {}],
		// Each figure of everything, of an envelope now, and of one of each thing it may be about.
		...figures.ids.flatMap((ids): Call[] => [
			["figures.read", { ids }],
			["figures.read", { ids, envelopeId }],
			["figures.read", { ids, ...scope }],
		]),
		// Bob paid for the corrected one, and I have a share in it.
		...["paid", "share"].flatMap((part) =>
			[ledger.userId, bobId].map(
				(id): Call => [
					"figures.read",
					{
						ids: `correction.${part}`,
						transactionId: corrected.correctsId as string,
						personId: `user:${id}`,
					},
				],
			),
		),
		["needs-you.list"],
		["recurring.get", { id: templateId }],
		["recurring.list", {}],
		["recurring.summary"],
		["search.search", { q: "a" }],
		["settings.get"],
		["settings.getPage", { page: "analytics" }],
		["settings.listCategoryPreferences", {}],
		["settings.listFavoriteRates", {}],
	];
}

/**
 * The reads and figures that count shared costs, as the search below finds
 * them. A read of neither list fails it, and so does one that stopped counting
 * them, on the server and the phone alike.
 */
const COUNTING = [
	"accounts.netWorth",
	"accounts.runway",
	"accounts.summary",
	"balance.person",
	"budget.afford",
	"budget.bankCheck",
	"budget.coverSources",
	"budget.heldForOthers",
	"budget.holds",
	"budget.leftInLimits",
	"budget.leftThisWeek",
	"budget.leftToSpend",
	"budget.month",
	"budget.monthSummary",
	"budget.notPlannedYet",
	"budget.owed",
	"budget.pacing",
	"budget.planCost",
	"budget.planFill",
	"budget.unroutedShares",
	"budget.verdict",
	"budget.welcomeBackState",
	"budget.year",
	"correction.paid",
	"correction.share",
	"currencies.currencySpending",
	"entry.amount",
	"entry.share",
	"envelope.left",
	"envelope.spent",
	"expenses.list",
	"expenses.row",
	"expenses.titleSuggestions",
	"figures.glance",
	"figures.insightsCashflow",
	"figures.insightsMonths",
	"figures.insightsSummary",
	"figures.insightsYtd",
	"glance.spent",
	"glance.spentLast",
	"glance.spentLastToDate",
	"insights.byCategory",
	"insights.byMonth",
	"insights.dailyAverage",
	"insights.monthlyAverage",
	"insights.saved",
	"insights.spent",
	"insights.spentPrevious",
	"insights.ytd",
	"insights.ytdByCategory",
	"insights.ytdByCategoryUsd",
	"insights.ytdLastYear",
	"insights.ytdLastYearUsd",
	"insights.ytdUsd",
	"needs-you.list",
	"netWorth",
	"owed.owedToYou",
	"owed.youOwe",
	"project.member.balance",
	"project.member.paid",
	"project.member.received",
	"project.member.sent",
	"project.member.share",
	"project.total",
	"search.search",
	"spent",
];
/** The ones of the person's own rows alone. */
const OWN_ROWS_ALONE = [
	"accounts.balance",
	"accounts.defaults",
	"accounts.export",
	"accounts.get",
	"accounts.list",
	"accounts.order",
	"budget.drafts",
	"budget.hiddenRows",
	"budget.history",
	"budget.interestEstimate",
	"budget.migration",
	"budget.moneyIn",
	"budget.payoffPlan",
	"budget.payoffProjection",
	"budget.rules",
	"budget.totalDebt",
	"budget.typicalIncome",
	"categories.get",
	"categories.list",
	"currencies.convert",
	"currencies.rateSeries",
	"currencies.rateTable",
	"entry.catalog",
	"entry.defaultRateTypes",
	"entry.rateOptions",
	"expenses.duplicates",
	"expenses.get",
	"figures.firstDay",
	"glance.moneyIn",
	"insights.income",
	"netWorthChange.closed",
	"netWorthChange.exchange",
	"netWorthChange.income",
	"netWorthChange.notLogged",
	"netWorthChange.opened",
	"netWorthChange.revaluation",
	"netWorthChange.spending",
	"netWorthChange.total",
	"notTracked",
	"rate.dollarToday",
	"recurring.amount",
	"recurring.cost.in.month",
	"recurring.cost.in.quarter",
	"recurring.cost.in.year",
	"recurring.cost.out.month",
	"recurring.cost.out.quarter",
	"recurring.cost.out.year",
	"recurring.get",
	"recurring.list",
	"recurring.summary",
	"settings.get",
	"settings.getPage",
	"settings.listCategoryPreferences",
	"settings.listFavoriteRates",
];
/** Suggestions a shared cost can move, though not in these accounts: what could be planned, not what was spent or is left. */
const SUGGESTIONS = [
	"budget.draftOutcome",
	"budget.fillFromTargets",
	"budget.setupPreset",
];

/** What a screen gets of each call: the answer, or the refusal's code. A cursor is signed with each side's own secret. */
async function answers(api: RetrospendClient, calls: readonly Call[]) {
	const found: Record<string, unknown> = {};
	for (const [i, [route, input]] of calls.entries()) {
		if (i % 50 === 0) await forgetLimits();
		const answer = await callOn(api)(route.split("."), input, {
			context: {},
		}).catch((error: { code?: string }) => ({ refused: error.code }));
		found[`${route} ${JSON.stringify(input ?? {})}`] = JSON.parse(
			JSON.stringify(answer ?? null, (key, value) =>
				key === "nextCursor"
					? typeof value
					: // Where a server's own sync stands, for the engine protection replaces.
						key === "basis"
						? undefined
						: value,
			),
		);
	}
	return found;
}
const differing = (
	a: Record<string, unknown>,
	b: Record<string, unknown>,
): string[] =>
	Object.keys(a).filter(
		(call) => JSON.stringify(a[call]) !== JSON.stringify(b[call]),
	);

interface Seen {
	calls: Call[];
	before: Record<string, unknown>;
	after: Record<string, unknown>;
	/** What a phone answers that was given no shared row. */
	without: Record<string, unknown>;
	/** How the shared screens show a cost of mine and a project of mine. */
	filed: Record<"before" | "after", Filed>;
	/** The category I filed the cost under. */
	name: string;
}

/** What the screens of shared costs say the person filed, and left out of spending. */
async function filedOn(
	api: RetrospendClient,
	costId: string,
	{ bobId, projectId }: { bobId: string; projectId: string },
) {
	const bob = { type: "user" as const, id: bobId };
	const under = (rows: { id: string; category?: { name: string } | null }[]) =>
		rows.find((row) => row.id === costId)?.category?.name;
	const one = await api["shared-expenses"].get({ id: costId });
	const person = await api.people.get(bob);
	const ledger = await api.people.ledger({ ...bob, limit: 100 });
	const project = await api.projects.get({ id: projectId });
	return {
		cost: one.category?.name,
		person: under(person.rows),
		ledger: under(ledger.items),
		leftOut: project.excludeFromAnalytics,
	};
}
type Filed = Awaited<ReturnType<typeof filedOn>>;

describe("own shares after protection is turned on", () => {
	/** A Flex budget, and one on Limits with a limit by the week. */
	const styles: Partial<Record<"FLEX" | "LIMITS", Seen>> = {};
	const seen = () => Object.values(styles);

	async function lookAt(style: "FLEX" | "LIMITS"): Promise<Seen> {
		const { full, phones, userId } = await account();
		// The seeded shares are of other months: three of this one. USD 30.00 in two
		// that I paid, and 20.00 that Bob paid, filed under my own categories.
		const { bobId, categoryIds } = full.ledger;
		const [mine, his] = [userId, bobId].map((id) => ({
			type: "user" as const,
			id,
		}));
		const dinner = {
			currency: "USD",
			date: "2026-10-12",
			splitWith: [mine, his] as never,
			splitMode: "EQUAL" as const,
		};
		const costs = phones.server["shared-expenses"];
		const first = await costs.create({
			...dinner,
			amount: "30",
			description: "Dinner",
			paidBy: mine as never,
			categoryId: categoryIds[0],
		});
		const taxi = await costs.create({
			...dinner,
			amount: "20",
			description: "Taxi",
			paidBy: his as never,
		});
		// One he paid that nobody filed: it follows my pick for his taxi.
		await costs.create({
			...dinner,
			amount: "8",
			description: "Coffee",
			paidBy: his as never,
		});
		// One of somebody I owe, whose costs I never filed: it waits for my pick.
		const carl = {
			type: "user" as const,
			id: (await createTestUser()).user.id,
		};
		await costs.create({
			...dinner,
			amount: "12",
			description: "Tickets",
			splitWith: [mine, carl] as never,
			paidBy: carl as never,
		});
		await phones.server.budget.setShareCategory({
			transactionId: taxi.id,
			categoryId: categoryIds[1] as string,
		});
		if (style === "LIMITS") {
			await phones.server.budget.setStyle({ id: randomUUID(), style });
			const { envelopeId } = await adminDb.envelopeCategory.findFirstOrThrow({
				where: { bookId: full.ledger.bookId, categoryId: categoryIds[1] },
			});
			// The taxi's: the dinner's envelope follows a Wealth account, and stays a goal.
			await phones.server.budget.setTarget({
				id: randomUUID(),
				envelopeId,
				kind: "MONTHLY",
				target: { kind: "MONTHLY", amount: "50000", cadence: "WEEK" },
			});
		}
		const trip = await phones.server.projects.create({ name: "Trip" });
		await phones.server.projects.setAnalyticsExclusion({
			id: trip.id,
			exclude: true,
		});
		const of = { bobId, projectId: trip.id };
		const { name } = await phones.server.categories.get({
			id: categoryIds[0] as string,
		});
		const calls = await readsOf(full);
		// A first look closes months and freezes values, as the phone's own does
		// before it exports.
		await answers(phones.server, calls);
		const before = await answers(phones.server, calls);
		const filedBefore = await filedOn(phones.server, first.id, of);
		await phones.turnOn();
		expect(
			await adminDb.budgetBook.count({ where: { createdById: userId } }),
		).toBe(0);
		const { api } = await phones.phone();
		const after = await answers(api, calls);
		const filed = {
			before: filedBefore,
			after: await filedOn(api, first.id, of),
		};
		const shared = async () =>
			(await phones.server.sync.sharedRows()).rows.filter(
				({ table }) => table === "User",
			) as never;
		const without = await answers(
			(await phones.phone(newDisk(), { shared })).api,
			calls,
		);
		return { calls, before, after, without, filed, name };
	}

	beforeAll(async () => {
		styles.FLEX = await onOneDay(ZONE, () => lookAt("FLEX"));
		styles.LIMITS = await onOneDay(ZONE, () => lookAt("LIMITS"));
	}, 900_000);

	it("asks every read the phone answers", () => {
		const reads = listContractRoutes(contract)
			.filter((r) => placeOf(r) === "phone" && r.method === "GET")
			.map((r) => r.key.join("."));
		expect(seen()).toHaveLength(2);
		for (const { calls } of seen())
			expect([...new Set(calls.map(([route]) => route))].sort()).toEqual(
				reads.sort(),
			);
	});

	it("gets an answer to all but two, which refuse the same before and after", () => {
		for (const { before } of seen()) {
			const refused = Object.keys(before).filter(
				(call) =>
					(before[call] as { refused?: string } | null)?.refused &&
					// Asked of everything, a figure of one thing refuses.
					!(call.startsWith("figures.read") && !call.includes("personId")),
			);
			expect(refused.map((call) => call.split(" ")[0])).toEqual([
				// The account is no debt, and a budget is there already.
				"budget.interestEstimate",
				"budget.setupPreset",
			]);
		}
	});

	it("P33: own shares count in spending and budget as they did before turning on", () => {
		// The reads that count a shared cost, found by leaving those rows out.
		const counting = seen().flatMap((s) => differing(s.after, s.without));
		/** A route, or the figure `figures.read` was asked for. */
		const namesOf = (some: readonly string[]) => {
			const names = some.map((call) => {
				const [route = "", input = "{}"] = call.split(/ (.*)/);
				return (JSON.parse(input) as { ids?: string }).ids ?? route;
			});
			return [...new Set(names)].sort();
		};
		expect(namesOf(counting)).toEqual(COUNTING);
		expect(namesOf(seen().flatMap((s) => Object.keys(s.after)))).toEqual(
			[...COUNTING, ...OWN_ROWS_ALONE, ...SUGGESTIONS].sort(),
		);
		for (const { before, after } of seen()) {
			const changed = differing(before, after).filter((call) =>
				counting.includes(call),
			);
			expect(
				Object.fromEntries(changed.map((c) => [c, [before[c], after[c]]])),
			).toEqual({});
		}
		// What they are filed under, which only the phone knows now.
		for (const { filed, name } of seen()) {
			expect(filed.before).toEqual({
				cost: name,
				person: name,
				ledger: name,
				leftOut: true,
			});
			expect(filed.after).toEqual(filed.before);
		}
	});

	it("leaves every other read as it was too", () => {
		for (const { before, after } of seen())
			expect(
				Object.fromEntries(
					differing(before, after).map((c) => [c, [before[c], after[c]]]),
				),
			).toEqual({});
	});
});

// ── P32 ─────────────────────────────────────────────────────────────────────

/** Every shared route the allowlist names, as `METHOD /path`. */
const SHARED_ROUTES = Object.entries(V1_ALLOWED)
	.filter(([, why]) => why.startsWith("Shared:"))
	.map(([route]) => route);
const routeOf = (sent: string) => {
	const [method, path = ""] = sent.split(" /api/v1");
	return SHARED_ROUTES.find((route) => {
		const [m, template = ""] = route.split(" ");
		return (
			m === method &&
			new RegExp(`^${template.replace(/\{\w+\}/g, "[^/]+")}$`).test(path)
		);
	});
};

describe("shared costs on the phones of an account that turned protection on", () => {
	let one: Awaited<ReturnType<ReturnType<typeof phonesOf>["phone"]>>;
	let phones: ReturnType<typeof phonesOf>;
	/** The other person, with an ordinary account. */
	let bobs: RetrospendClient;
	let me: { type: "user"; id: string };
	let bob: { type: "user"; id: string };

	beforeAll(async () => {
		const made = await account();
		phones = made.phones;
		await phones.turnOn();
		one = await phones.phone();
		phones.net.sent.length = 0;
		me = { type: "user", id: made.userId };
		// Somebody new, so that every amount below is of these tests.
		bob = { type: "user", id: (await createTestUser()).user.id };
		bobs = phonesOf({
			userId: bob.id,
			headers: await asMobile(bob.id),
			zone: ZONE,
			bundle: device,
		}).server;
	}, 180_000);
	beforeEach(forgetLimits);

	const dinner = (over: object = {}) => ({
		id: randomUUID(),
		description: "Dinner",
		amount: "30.00",
		currency: "USD",
		date: "2026-10-12",
		paidBy: me,
		splitMode: "EQUAL" as const,
		splitWith: [me, bob],
		...over,
	});
	/** What each side says the other owes, or is owed, in USD cents. */
	const between = async () => {
		const net = async (api: RetrospendClient, other: string) => {
			const { people } = await api.people.list();
			return partsOf(people.find((p) => p.person.key === `user:${other}`));
		};
		return [await net(one.api, bob.id), await net(bobs, me.id)];
	};
	const partsOf = (balance?: { parts: { amount: unknown }[] }) =>
		(balance?.parts ?? []).map((part) => part.amount);
	const usd = (minor: number) => [{ minor, currency: "USD" }];

	it("P32: shared expenses work for a protected account: add, edit, undo, delete and answer", async () => {
		const shared = one.api["shared-expenses"];
		const add = dinner();
		await shared.previewCreate(add);
		await shared.create(add);
		// 30.00 in two: Bob owes 15.00, and both sides say so.
		expect(await between()).toEqual([usd(1500), usd(-1500)]);
		const edit = { ...add, amount: "50.00" };
		await shared.previewUpdate(edit);
		const edited = await shared.update(edit);
		expect(await between()).toEqual([usd(2500), usd(-2500)]);
		await shared.undo({ token: edited.undo as string });
		expect(
			(await bobs["shared-expenses"].get({ id: add.id })).amount.minor,
		).toBe(3000);
		const gone = { id: add.id, confirmUnsettled: true };
		await shared.previewDelete(gone);
		const { undo } = await shared.delete(gone);
		expect(await between()).toEqual([[], []]);
		await shared.undo({ token: undo as string });
		expect(await between()).toEqual([usd(1500), usd(-1500)]);

		// Somebody else's cost with me on it, answered both ways, and asked to be
		// fixed. I share nothing else with them, so nothing settles against it.
		const carl = {
			type: "user" as const,
			id: (await createTestUser()).user.id,
		};
		const carls = phonesOf({
			userId: carl.id,
			headers: await asMobile(carl.id),
			zone: ZONE,
			bundle: device,
		}).server;
		const flat = await carls.projects.create({ name: "Flat" });
		await carls.projects.update({ id: flat.id, autoAcceptSplits: false });
		await carls.projects.addMember({ id: flat.id, person: me });
		const { id } = await carls["shared-expenses"].create(
			dinner({
				paidBy: carl,
				splitWith: [me, carl],
				description: "Taxi",
				projectId: flat.id,
			}),
		);
		const owed = async () =>
			partsOf(await carls.people.get({ type: "user", id: me.id }));
		await shared.previewAccept({ id });
		const accepted = await shared.accept({ id });
		expect((await shared.get({ id })).title).toBe("Taxi");
		await shared.undo({ token: accepted.undo as string });
		await shared.previewReject({ id });
		const rejected = await shared.reject({ id });
		expect(await owed()).toEqual([]);
		await shared.undo({ token: rejected.undo as string });
		expect(await owed()).toEqual(usd(1500));
		await one.api.corrections.previewAskToFix({ id });
		const asked = await one.api.corrections.askToFix({ id });
		await one.api.corrections.undo({ token: asked.undo as string });
	}, 60_000);

	it("P32: people work for a protected account: add, look at and remind", async () => {
		const { api } = one;
		const sam = await api.people.create({ name: "Sam" });
		await api["shared-expenses"].create(
			dinner({ splitWith: [me, { type: sam.type, id: sam.id }] }),
		);
		expect(
			partsOf(await api.people.get({ type: sam.type, id: sam.id })),
		).toEqual(usd(1500));
		const { items } = await api.people.ledger({ ...bob, limit: 50 });
		expect(items.length).toBeGreaterThan(0);
		await api.people.remind(bob);
		await api["payment-methods"].replace({
			methods: [{ type: "venmo", identifier: "@ann", visibility: "PUBLIC" }],
		} as never);
		expect((await api["payment-methods"].list()).items).toHaveLength(1);
		await api["payment-methods"].match(bob);
	}, 60_000);

	it("P32: payments work for a protected account: record, undo, confirm and let go", async () => {
		const { api } = one;
		// He owes 15.00 from the first test.
		await api.people.settle(bob);
		const paid = {
			person: bob,
			direction: "incoming" as const,
			amount: "4.00",
			currency: "USD",
		};
		await api.payments.previewRecord(paid);
		const recorded = await api.payments.record(paid);
		expect(await between()).toEqual([usd(1100), usd(-1100)]);
		await api.payments.undo({ token: recorded.undo as string });
		expect(await between()).toEqual([usd(1500), usd(-1500)]);
		const claim = await bobs.payments.record({
			...paid,
			person: me,
			direction: "outgoing",
			amount: "3.00",
		});
		await api.payments.previewConfirm({ id: claim.id });
		await api.payments.confirm({ id: claim.id });
		expect(await between()).toEqual([usd(1200), usd(-1200)]);

		const letGo = {
			id: randomUUID(),
			participant: bob,
			amount: "2.00",
			currency: "USD",
			envelopeId: null,
		};
		await api.budget.previewForgive(letGo);
		const { undo } = await api.budget.forgive(letGo);
		expect(await between()).toEqual([usd(1000), usd(-1000)]);
		await api.budget.previewUndo({ token: undo as string });
		await api.budget.undo({ token: undo as string });
		await api.budget.forgive(letGo);
		await api.budget.unforgive({ paymentId: letGo.id });
		expect(await between()).toEqual([usd(1200), usd(-1200)]);
	}, 60_000);

	it("P32: projects work for a protected account, from start to end, the same on both phones", async () => {
		const { projects } = one.api;
		const { id } = await projects.create({
			name: "Trip",
			primaryCurrency: "USD",
		});
		await projects.update({ id, description: "Two weeks" });
		await projects.addMember({ id, person: bob, role: "CONTRIBUTOR" });
		const sam = await one.api.people.create({ name: "Sam two" });
		const samRef = { type: sam.type, id: sam.id };
		await projects.addMember({ id, person: samRef });
		expect((await projects.members({ id })).items).toHaveLength(3);
		const member = { id, type: sam.type, personId: sam.id };
		await projects.previewSetMemberDates({ ...member, joinedOn: "2026-10-01" });
		await projects.setMemberDates({ ...member, joinedOn: "2026-10-01" });
		await projects.removeMember(member);
		const link = await projects.createMagicLink({
			id,
			roleGranted: "CONTRIBUTOR",
		});
		expect((await projects.magicLinks({ id })).items).toHaveLength(1);
		await projects.revokeMagicLink({ id, linkId: link.id });
		await projects.resetMagicLink({ id, role: "VIEWER" });

		await one.api["shared-expenses"].create(dinner({ projectId: id }));
		expect((await projects.list()).items.map((p) => p.id)).toContain(id);
		// Bob sees the same project and the same expense in it.
		expect((await bobs.projects.get({ id })).expenses).toHaveLength(1);
		await projects.summary({ id });
		await projects.settleAllPlan({ id });
		await projects.previewSettleAll({ id });
		const settled = await projects.settleAll({ id });
		expect(settled.settled).toHaveLength(1);
		await projects.undoSettleAll({ id, token: settled.undo as string });

		await one.sync();
		const two = await phones.phone();
		expect(await two.api.projects.get({ id })).toEqual(
			await projects.get({ id }),
		);
		expect(await two.api.people.list()).toEqual(await one.api.people.list());
		expect(await two.api.figures.glance()).toEqual(
			await one.api.figures.glance(),
		);

		await projects.previewDelete({ id });
		await projects.delete({ id });
		const his = await bobs.projects.create({ name: "Bob's trip" });
		const invite = await bobs.projects.createMagicLink({
			id: his.id,
			roleGranted: "CONTRIBUTOR",
		});
		await projects.joinWithInvite({ linkId: invite.id });
		expect((await projects.get({ id: his.id })).name).toBe("Bob's trip");
	}, 90_000);

	it("P32: notices about shared costs reach a protected account", async () => {
		const { notifications } = one.api;
		const { items } = await notifications.list({});
		expect(items.length).toBeGreaterThan(0);
		await notifications.markRead({ id: items[0]?.id as string });
		await notifications.markAllRead();
		expect(await notifications.unreadCount()).toEqual({ count: 0 });
	});

	it("P32: the phones used every shared route the allowlist names", () => {
		const used = new Set(phones.net.sent.map(routeOf));
		expect(SHARED_ROUTES.length).toBeGreaterThan(40);
		expect(SHARED_ROUTES.filter((route) => !used.has(route))).toEqual([]);
	});
});
