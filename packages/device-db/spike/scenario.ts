// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** The same v1 calls, run once on Postgres and once on the device client. */
export type Answer = { ok: true; body: any } | { ok: false; error: unknown };
export type Call = (route: string, input?: unknown) => Promise<any>;


export async function scenario(call: Call, home: string, dropBook: () => Promise<unknown>) {
	// One database, more than one recording: ids are per home currency.
	const uuid = (n: number) => `00000000-0000-4000-8${home === "KWD" ? "1" : "0"}00-${String(n).padStart(12, "0")}`;
	// Reads over the untouched ledger.
	const list = await call("accounts.list");
	await call("accounts.summary");
	await call("accounts.netWorth", {});
	await call("accounts.runway", {});
	await call("accounts.defaults");
	await call("accounts.order");
	for (const a of list.accounts.slice(0, 4)) await call("accounts.get", { id: a.id });
	const page1 = await call("expenses.list", { limit: 50 });
	await call("expenses.list", { limit: 50, filter: "range=all" });
	const all1 = await call("expenses.list", { limit: 30, filter: "range=all" });
	await call("expenses.list", { limit: 30, filter: "range=all", cursor: all1.nextCursor });
	await call("expenses.list", { limit: 20, filter: "range=all&kind=payment" });
	await call("expenses.list", { limit: 20, filter: "range=all&cat=none" });
	await call("expenses.list", { limit: 20, filter: "range=all&kind=in,refund" });
	const firstIds = (page1.items as { id: string; kind?: string; type?: string }[]).map((i) => i.id).filter((id) => !id.includes(":"));
	for (const id of firstIds.slice(0, 5)) {
		await call("expenses.get", { id });
		await call("expenses.row", { id });
	}
	await call("expenses.titleSuggestions", { q: "ex" });
	const month = await call("budget.month", {});
	await call("budget.month", { month: 202609 });
	await call("budget.verdict", {});
	await call("budget.leftToSpend", {});
	await call("budget.history", {});
	await call("budget.year", {});
	await call("budget.owed", {});
	await call("budget.monthSummary", { month: 202609 });
	await call("budget.welcomeBackState", {});
	await call("budget.bankCheck", {});
	await call("budget.rules", {});
	await call("budget.drafts", { kind: "WHAT_IF" });
	await call("budget.pacing", {});
	await call("budget.unroutedShares", {});
	await call("budget.hiddenRows", {});
	await call("budget.fillFromTargets", {});
	await call("budget.setupPreset", { style: "FLEX" });
	await call("figures.glance");
	await call("figures.firstDay");
	await call("figures.insightsSummary", { from: "2026-09-01", to: "2026-10-15", compare: "true" });
	await call("figures.insightsMonths", { to: "2026-10-15" });
	await call("figures.insightsYtd", {});
	await call("figures.insightsCashflow", { from: "2026-09-01", to: "2026-10-15" });
	await call("figures.read", { ids: "spent,netWorth,owed.owedToYou" });
	const recurring = await call("recurring.list", {});
	await call("recurring.summary");
	const categories = await call("categories.list", {});
	await call("entry.catalog");
	await call("entry.rateOptions", { currency: home === "USD" ? "ARS" : "USD", date: "2026-10-10" });
	await call("entry.defaultRateTypes");
	await call("activity.lastActivity", {});
	await call("activity.markSeen", {});
		await call("needsYou.list", {});

	// Accounts: create, balance, rename, close, delete, each previewed and undone.
	const acc = {
		id: uuid(1), name: "Spike bank", type: "CASH", currency: "USD",
		balance: "1234.56", isLiquid: true, inBudget: true,
	};
	await call("accounts.previewCreate", acc);
	const made = await call("accounts.create", acc);
	await call("accounts.create", acc);
	await call("accounts.get", { id: uuid(1) });
	await call("accounts.previewUndo", { token: made.undo });
	await call("accounts.undo", { token: made.undo });
	await call("accounts.undo", { token: made.undo });
	await call("accounts.list");
	const held = list.accounts.filter((a: any) => !a.closedAt);
	for (const [i, a] of held.slice(0, 3).entries()) {
		const input = { id: a.id, balance: "777.77" };
		await call("accounts.previewUpdateBalance", input);
		const w = await call("accounts.updateBalance", input);
		if (i !== 1) await call("accounts.undo", { token: w.undo });
	}
	await call("accounts.summary");

	// Expenses.
	const cat = categories.items?.[0]?.id ?? categories.categories?.[0]?.id;
	const exp = { id: uuid(2), title: "Spike coffee", amount: "12.35", currency: "USD", date: "2026-10-14", categoryId: cat };
	await call("expenses.previewCreate", exp);
	const e = await call("expenses.create", exp);
	await call("expenses.create", exp);
	await call("expenses.get", { id: uuid(2) });
	const edit = { ...exp, amount: "20.05", currency: "EUR", date: "2026-08-03" };
	await call("expenses.previewUpdate", edit);
	const u = await call("expenses.update", edit);
	await call("budget.month", { month: 202608 });
	await call("expenses.previewUndo", { token: u.undo });
	await call("expenses.undo", { token: u.undo });
	await call("expenses.create", { ...exp, id: uuid(3), title: "Spread", amount: "1200", amortizeOver: 4 });
	await call("expenses.previewDelete", { id: uuid(3) });
	const d = await call("expenses.delete", { params: { id: uuid(3) } });
	await call("expenses.undo", { token: d.undo });
	await call("expenses.bulkCategory", { ids: firstIds.slice(0, 3), categoryId: cat });
	await call("expenses.undo", { token: e.undo });
	const e2 = await call("expenses.create", { ...exp, id: uuid(6), currency: home, amount: "99.99" });
	await call("expenses.undo", { token: e2.undo });
	await call("expenses.list", { limit: 20 });
	await call("expenses.list", { limit: 20, filter: `cat=${cat}` });
	await call("figures.glance");
	await call("figures.insightsSummary", { from: "2026-09-01", to: "2026-10-15", compare: "true" });

	// Transfers and income: legs, the leg trigger, the fee.
	const [a1, a2] = held;
	const tr = { id: uuid(4), fromAccountId: a1.id, toAccountId: a2.id, fromAmount: "10.5", fee: { amount: "1.25" }, date: "2026-10-12" };
	await call("transfers.previewCreate", tr);
	const t = await call("transfers.create", tr);
	await call("accounts.list");
	await call("transfers.undo", { token: t.undo });
	const inc = { id: uuid(5), title: "Bonus", amount: "500", currency: a1.currency, into: a1.id, date: "2026-10-10" };
	await call("income.previewCreate", inc);
	const n = await call("income.create", inc);
	await call("accounts.get", { id: a1.id });
	await call("income.undo", { token: n.undo });

	// The budget.
	const envelopes = (month.envelopes ?? month.groups?.flatMap((g: any) => g.envelopes) ?? []) as { id: string }[];
	const assign = { batchId: uuid(10), month: 202610, mode: "add", items: envelopes.slice(0, 2).map((x, i) => ({ id: uuid(11 + i), envelopeId: x.id, amount: String(50 + i) })) };
	await call("budget.previewAssign", assign);
	const as = await call("budget.assign", assign);
	await call("budget.month", {});
	await call("budget.undo", { token: as.undo });
	const toLimits = await call("budget.setStyle", { id: uuid(22), style: "LIMITS" });
	const limit = { id: uuid(20), envelopeId: envelopes[3]?.id, amount: "1234", scope: "FROM_NOW_ON" };
	await call("budget.previewSetLimit", limit);
	const li = await call("budget.setLimit", limit);
	await call("budget.previewUndo", { token: li.undo });
	await call("budget.undo", { token: li.undo });
	await call("budget.month", {});
	await call("budget.undo", { token: toLimits.undo });
	const style = { id: uuid(21), style: "SAVE_FIRST" };
	await call("budget.previewSetStyle", style);
	const st = await call("budget.setStyle", style);
	await call("budget.month", {});
	await call("budget.undo", { token: st.undo });
	await call("budget.month", {});

	// Recurring.
	const items = (recurring.items ?? recurring.recurring ?? []) as any[];
	for (const it of items.filter((x) => x.state !== "upcoming" && !x.paused).slice(0, 4)) {
		const input = { id: it.id, dueAt: it.dueAt, ...(it.amountMode === "ask" ? { amount: "50" } : {}) };
		await call("recurring.previewConfirm", input);
		const c = await call("recurring.confirm", input);
		await call("recurring.undo", { token: c.undo });
		await call("recurring.confirm", input);
	}
	await call("recurring.list", {});
	await call("figures.glance");

	// The rest of the personal writes, each previewed when it has a twin.
	const both = async (route: string, input: unknown) => {
		const [g, r] = route.split(".") as [string, string];
		await call(`${g}.preview${r[0]?.toUpperCase()}${r.slice(1)}`, input);
		return call(route, input);
	};
	const undo = async (g: string, w: any) => {
		await call(`${g}.previewUndo`, { token: w?.undo ?? "none" });
		return call(`${g}.undo`, { token: w?.undo ?? "none" });
	};
	const catIds = ((categories.items ?? categories.categories ?? []) as { id: string }[]).map((c) => c.id);
	const nc = await both("categories.create", { id: uuid(40), name: "Spike cat", color: "teal" });
	await undo("categories", nc);
	await both("categories.create", { id: uuid(41), name: "Second cat", color: "red", kind: "expense" });
	await both("categories.create", { id: uuid(42), name: "Second cat", color: "red" });
	const uc = await both("categories.update", { id: catIds[1], name: "Renamed", color: "pink", excludeByDefault: true });
	await undo("categories", uc);
	await both("categories.update", { id: catIds[1], color: "blue", expectedVersion: 0 });
	await call("expenses.create", { id: uuid(44), title: "In second", amount: "3.5", currency: home, date: "2026-10-13", categoryId: uuid(41) });
	const mg = await both("categories.merge", { id: uuid(41), targetId: catIds[3] });
	await call("expenses.list", { limit: 20, filter: `cat=${catIds[3]}` });
	await undo("categories", mg);
	await call("categories.list", {});
	const dc = await both("categories.delete", { id: uuid(41), uncategorize: true });
	await call("budget.month", {});
	await undo("categories", dc);
	await call("search.search", { q: "spike" });
	await call("search.search", { q: "row" });
	await call("expenses.list", { limit: 20, filter: "q=e&range=all" });
	await call("expenses.titleSuggestions", { q: "e" });

	const nr = await both("recurring.create", { id: uuid(50), name: "Gym", amount: "30", currency: "USD", categoryId: cat, frequency: "MONTHLY", nextDueDate: "2026-10-15" });
	await call("recurring.update", { id: uuid(50), amount: "35", frequency: "WEEKLY", paused: false });
	const got = await call("recurring.get", { id: uuid(50) });
	const sk = await both("recurring.skip", { id: uuid(50), dueAt: got.dueAt });
	await call("recurring.previewUndoSkip", { token: sk?.undo ?? "none" });
	await call("recurring.undoSkip", { token: sk?.undo ?? "none" });
	const dr = await both("recurring.delete", { id: uuid(50) });
	await call("recurring.undoDelete", { token: dr?.undo ?? "none" });
	await call("recurring.summary");
	void nr;

	const di = await both("income.create", { id: uuid(51), title: "Side job", amount: "700", currency: home, into: a2.id, date: "2026-10-09" });
	void di;
	const ddi = await both("income.delete", { id: uuid(51) });
	await undo("income", ddi);
	const tr2 = await both("transfers.create", { id: uuid(52), fromAccountId: null, fromCurrency: "USD", toAccountId: a2.id, fromAmount: "99.95", date: "2026-10-01", note: "found" });
	void tr2;
	const dt = await both("transfers.delete", { id: uuid(52) });
	await undo("transfers", dt);

	const acct = held[3];
	const sr = await both("accounts.setRateType", { id: acct.id, rateType: "official", from: "2026-10-01" });
	await undo("accounts", sr);
	const ua = await both("accounts.update", { id: acct.id, name: "New name", type: acct.type, currency: acct.currency, balance: "42.5", isLiquid: true, inBudget: false });
	await undo("accounts", ua);
	const cl = await both("accounts.close", { id: acct.id });
	await call("accounts.list");
	await undo("accounts", cl);
	const da = await both("accounts.delete", { id: held[4].id });
	await call("accounts.summary");
	await undo("accounts", da);
	await call("accounts.setOrder", { order: held.map((a: any) => a.id).reverse() });
	await call("accounts.order");
	await call("accounts.netWorth", {});

	const env = envelopes.map((x) => x.id);
	await call("budget.coverSources", { envelopeId: env[2] });
	await call("budget.afford", { amount: "100" });
	await call("budget.planFill", { source: "TARGETS" });
	await call("budget.planCost", {});
	await call("budget.payoffPlan", {});
	await call("budget.payoffProjection", { strategy: "SNOWBALL", extraMonthly: "50" });
	const debts = list.accounts.filter((a: any) => a.type.startsWith("LIABILITY"));
	for (const d of debts.slice(0, 2)) await call("budget.interestEstimate", { liabilityId: d.id });
	const mv = await both("budget.move", { id: uuid(60), month: 202610, from: env[9], to: env[10], amount: "12", kind: "MOVE" });
	await undo("budget", mv);
	const cv = await both("budget.cover", { id: uuid(61), month: 202610, envelopeId: env[0], from: env[9], amount: "5" });
	await undo("budget", cv);
	await both("budget.createEnvelope", { id: uuid(62), name: "Bike", groupId: null, kind: "SAVINGS", target: { kind: "SAVINGS", amount: "300", dueDate: "2027-03-01" } });
	const up = await both("budget.updateEnvelope", { id: uuid(63), envelopeId: env[4], name: "Other name", categoryIds: [uuid(41)] });
	await undo("budget", up);
	const tg = await both("budget.setTarget", { id: uuid(64), envelopeId: env[5], kind: "BILL", target: { kind: "BILL", amount: "80", dueDate: "2026-11-20", repeat: "MONTHLY" } });
	await undo("budget", tg);
	const me = await both("budget.mergeEnvelopes", { id: uuid(65), intoId: env[11], fromIds: [env[12]] });
	await undo("budget", me);
	const ar = await both("budget.archiveEnvelope", { id: uuid(66), envelopeId: env[13] });
	await undo("budget", ar);
	const pl = await both("budget.savePayoffPlan", { strategy: "AVALANCHE", extraMonthly: "25", envelopeId: env[14] });
	await call("budget.payoffPlan", {});
	await undo("budget", pl);
	const debt = debts[0];
	if (debt) {
		const pay = await both("budget.recordDebtPayment", { id: uuid(67), liabilityId: debt.id, fromAccountId: null, envelopeId: env[15], principal: "10", interest: "1.5", date: "2026-10-11" });
		await undo("budget", pay);
	}
	const rec = await both("budget.reconcile", { id: uuid(68), bank: "5000" });
	await undo("budget", rec);
	const per = await both("budget.setPeriod", { startDay: 5 });
	await call("budget.month", {});
	await undo("budget", per);
	await call("budget.createRule", { id: uuid(69), name: "Ten percent", match: { kind: "ANY" }, action: { kind: "PERCENT", basisPoints: 1000 }, envelopeId: env[24] });
	await both("income.create", { id: uuid(70), title: "Ruled", amount: "1000", currency: home, date: "2026-10-14" });
	await call("budget.month", {});
	await call("budget.rules", {});
	await call("budget.saveDraft", { id: uuid(71), kind: "PLAN", month: 202611, lines: [{ envelopeId: env[1], amount: "77" }] });
	await call("budget.drafts", { kind: "PLAN" });
	await call("budget.draftOutcome", { draftId: uuid(71) });
	const fp = await both("budget.fundPlanNow", { draftId: uuid(71), batchId: uuid(72) });
	await undo("budget", fp);
	await call("budget.acknowledgeMonth", { month: 202609, revision: 1 });
	await call("budget.pause", {});
	await call("budget.resume", {});
	await call("budget.export", {});
	const ny = await call("needsYou.list", {});
	await call("needsYou.snooze", { id: uuid(73), itemId: ny.items?.[0]?.id, until: "2026-10-20" });
	await call("needsYou.list", {});
	await call("figures.glance");

	// Start over: reset and set up again.
	await call("budget.previewReset", { batchId: uuid(30) });
	await call("budget.reset", { batchId: uuid(30) });
	await dropBook();
	await call("budget.month", {});
	const setup = {
		style: "LIMITS",
		groups: [{ key: "g", name: "Spending", role: "SPENDING" }],
		envelopes: [
			{ key: "a", name: "Food", groupKey: "g", kind: "MONTHLY", isDefault: true, categoryIds: [cat], target: { kind: "MONTHLY", amount: "500", mode: "REFILL", cadence: "MONTH" } },
		],
	};
	await call("budget.previewSetup", setup);
	await call("budget.setupPreset", { style: "FLEX" });
	const su = await call("budget.setup", setup);
	await call("budget.month", {});
	if (su?.undo) await call("budget.undo", { token: su.undo });
	await call("budget.month", {});
}
