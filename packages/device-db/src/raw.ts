/**
 * The raw SQL a personal route reaches, matched by its text. Anything not
 * listed throws, so a new statement on the server fails here loudly.
 */
import { cappedCounted } from "@retrospend/domain/accounts/places";
import { Dec } from "@retrospend/domain/precise-decimal";
import type { View } from "./client";
import { type State, select } from "./filter";
import { modelOf, type Row, type Table, Unsupported } from "./table";

type Run = (view: View, values: readonly unknown[], owner: object) => unknown;
const saved = new WeakMap<object, Map<string, State>>();
const pointsOf = (view: View) => {
	let m = saved.get(view);
	if (!m) saved.set(view, (m = new Map()));
	return m;
};
const pick = (rows: Row[], cols: string[]) =>
	rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
const byId = (a: Row, b: Row) => ((a.id as string) < (b.id as string) ? -1 : 1);

/** What each site is on a device, for the report: a no-op, or a port. */
const SITES: [RegExp, Run][] = [
	// One user, one process: no role to set, nothing to lock against.
	[/^SELECT set_config\(/, () => 0],
	[/^SELECT pg_advisory_xact_lock\(/, () => 0],
	[
		/^SAVEPOINT (\w+)$/,
		(v, _x, o) => {
			pointsOf(v).set((o as { text: string }).text.split(" ").at(-1) as string, v.savepoint());
			return 0;
		},
	],
	[/^RELEASE SAVEPOINT \w+$/, () => 0],
	[
		/^ROLLBACK TO SAVEPOINT (\w+)$/,
		(v, _x, o) => {
			v.restore(pointsOf(v).get((o as { text: string }).text.split(" ").at(-1) as string) as State);
			return 0;
		},
	],
	[
		/^SELECT "id" FROM "category" WHERE "id" = \? AND "userId" = \? FOR UPDATE$/,
		(v, [id, userId]) => pick(select(v.state, modelOf("Category"), { id, userId }), ["id"]),
	],
	[
		/^SELECT "id", "updatedAt" FROM "expense" WHERE "id" = ANY\(\?\) AND "userId" = \? ORDER BY "id"( FOR UPDATE)?$/,
		(v, [ids, userId]) =>
			pick(select(v.state, modelOf("Expense"), { id: { in: ids }, userId }).sort(byId), ["id", "updatedAt"]),
	],
	[
		/^UPDATE "asset_account" SET "countedUnits" = GREATEST\(0, "countedUnits" - \?\) WHERE "id" = \?$/,
		(v, [units, id]) => {
			const a = (v.state.AssetAccount as Table).rows.get(id as string);
			if (!a) return 0;
			const next = Dec.max(0, new Dec(String(a.countedUnits)).minus(String(units)));
			v.statement(() => v.update(modelOf("AssetAccount"), a, { countedUnits: next, updatedAt: a.updatedAt }));
			return 1;
		},
	],
	[
		/^SELECT account_cap_counted\(\?\)$/,
		(v, [id]) => {
			const a = (v.state.AssetAccount as Table).rows.get(id as string);
			if (a)
				v.statement(() =>
					v.update(modelOf("AssetAccount"), a, {
						countedUnits: cappedCounted(a.type as string, new Dec(String(a.countedUnits)), new Dec(String(a.balance))),
						updatedAt: a.updatedAt,
					}),
				);
			return 1;
		},
	],
	[
		/category_shown_on_split\(/,
		(v, [splits, categories]) =>
			(splits as string[]).flatMap((splitId, i) => {
				const categoryId = (categories as string[])[i] as string;
				const c = (v.state.Category as Table).rows.get(categoryId);
				const st = (v.state.SharedTransaction as Table).rows.get(splitId);
				if (!c || !st) return [];
				const shown =
					(st.createdByType === "user" && st.createdById === c.userId) ||
					select(v.state, modelOf("SplitParticipant"), { transactionId: splitId, participantType: "user", participantId: c.userId }).length > 0;
				return shown ? [{ splitId, categoryId }] : [];
			}),
	],
	[
		/^SELECT DISTINCT "currency", "type" FROM "exchange_rate" WHERE "currency" IN \(/,
		(v, codes) => {
			const seen = new Map<string, Row>();
			for (const r of select(v.state, modelOf("ExchangeRate"), { currency: { in: codes } }))
				seen.set(`${r.currency}:${r.type}`, { currency: r.currency, type: r.type });
			return [...seen.values()];
		},
	],
	[
		/^SELECT "settings" FROM "user_page_setting" WHERE "userId" = \? AND "page" = \?::"Page" FOR UPDATE$/,
		(v, [userId, page]) => pick(select(v.state, modelOf("UserPageSetting"), { userId, page }), ["settings"]),
	],
	[
		/^SELECT category_holder_count\(\?, \?\) AS "n"$/,
		(v, [categoryId, holder]) => {
			const model = { expense: "Expense", template: "RecurringTemplate", sharedTransaction: "SharedTransaction", share: "SplitParticipant", budget: "Budget", envelopeLink: "EnvelopeCategory", preference: "AnalyticsCategoryPreference" }[holder as string];
			if (!model || !(v.state.Category as Table).rows.has(categoryId as string)) return [{ n: null }];
			return [{ n: BigInt(select(v.state, modelOf(model), { categoryId }).length) }];
		},
	],
	[
		/^INSERT INTO "user_page_setting" .* ON CONFLICT \("userId", "page"\) DO NOTHING$/,
		(v, [id, userId, page, settings]) =>
			v.statement(() => (v.insert(modelOf("UserPageSetting"), { id, userId, page, settings: JSON.parse(settings as string) }, true) ? 1 : 0)),
	],
	[
		// The people you share a split or a project with: the only other users a device holds.
		/^SELECT u\."id" FROM "user" u WHERE u\."id" <> \? AND \(/,
		(v, [userId]) => pick(select(v.state, modelOf("User"), { id: { not: userId } }), ["id"]),
	],
	// Row locks: the services read the rows again through the model.
	[/^SELECT 1 FROM "asset_account" WHERE .* FOR UPDATE$/, () => 0],
	[/^SELECT "id" FROM "\w+" WHERE "bookId" = \? ORDER BY "id" FOR UPDATE$/, () => 0],
	[
		/^SELECT "id" FROM "budget_book" WHERE "id" = \? FOR UPDATE$/,
		(v, [id]) => pick(select(v.state, modelOf("BudgetBook"), { id }), ["id"]),
	],
	[
		/^SELECT "version" FROM "envelope" WHERE "id" = \? FOR UPDATE$/,
		(v, [id]) => pick(select(v.state, modelOf("Envelope"), { id }), ["version"]),
	],
	[
		/^SELECT "version", (NULL::boolean|"balance" = \?::numeric) AS "balanceMatches" FROM "asset_account" WHERE "id" = \? AND "userId" = \?( FOR UPDATE)?$/,
		(v, values) => {
			const [id, userId] = values.slice(-2);
			const want = values.length === 3 ? new Dec(String(values[0])) : null;
			return select(v.state, modelOf("AssetAccount"), { id, userId }).map((a) => ({
				version: a.version,
				balanceMatches: want && want.eq(String(a.balance)),
			}));
		},
	],
	[
		/^SELECT currency, type, trim\(trailing '\.' from .* FROM exchange_rate WHERE currency = ANY\(\?\) AND date >= \?\) \) r ORDER BY date ASC$/,
		(v, [currencies, since]) => {
			const from = since as Date;
			const last = new Map<string, Row>();
			const out: Row[] = [];
			for (const r of select(v.state, modelOf("ExchangeRate"), { currency: { in: currencies } })) {
				if ((r.date as Date) >= from) out.push(r);
				else {
					const k = `${r.currency}:${r.type}`;
					const held = last.get(k);
					if (!held || (r.date as Date) > (held.date as Date)) last.set(k, r);
				}
			}
			return [...last.values(), ...out]
				.sort((a, b) => (a.date as Date).getTime() - (b.date as Date).getTime())
				.map((r) => ({ currency: r.currency, type: r.type, rate: new Dec(String(r.rate)).toFixed(), date: r.date }));
		},
	],
	[
		/^SELECT b\.id, b\."startDate", b\.currency, NOT EXISTS \(SELECT 1 FROM income_rule r .* LIMIT 1$/,
		(v, [userId]) =>
			select(v.state, modelOf("BudgetBook"), { createdById: userId, isPersonal: true, defaultEnvelopeId: { not: null } }).slice(0, 1).map((b) => ({
				id: b.id, startDate: b.startDate, currency: b.currency,
				idle:
					!select(v.state, modelOf("IncomeRule"), { bookId: b.id, active: true, archivedAt: null }).length &&
					!select(v.state, modelOf("IncomeRuleRun"), { bookId: b.id, skipped: false, batchId: { not: null } }).length,
			})),
	],
	[
		/^SELECT \( \(SELECT count\(\*\) FROM "settlement" WHERE "forgiveEnvelopeId" IN .*\)::int AS n$/,
		(v, [bookId, , , expenseId]) => {
			const ids = select(v.state, modelOf("Envelope"), { bookId }).map((e) => e.id);
			const n = (model: string, where: Row) => select(v.state, modelOf(model), where).length;
			return [{
				n:
					n("Settlement", { forgiveEnvelopeId: { in: ids } }) + n("ProjectParticipant", { budgetEnvelopeId: { in: ids } }) +
					n("Expense", { budgetEnvelopeId: { in: ids } }) +
					(expenseId
						? n("AccountLeg", { expenseId }) + n("Expense", { parentId: expenseId }) + n("Transfer", { feeExpenseId: expenseId }) + n("WealthTransfer", { sourceExpenseId: expenseId })
						: 0),
			}];
		},
	],
];
export const rawSeen = new Map<string, number>();

export function runRaw(view: View, _db: unknown, text: string, values: readonly unknown[]): unknown {
	const site = SITES.find(([re]) => re.test(text));
	rawSeen.set(text.slice(0, 120), (rawSeen.get(text.slice(0, 120)) ?? 0) + 1);
	if (!site) throw new Unsupported(`raw SQL: ${text.slice(0, 300)}`);
	return site[1](view, values, { text });
}
