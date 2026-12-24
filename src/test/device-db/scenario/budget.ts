/** The budget: money, envelopes, limits and styles. */
import type { World } from "./world";

export async function budget(w: World): Promise<void> {
	const {
		call,
		both,
		undo,
		id,
		envelopeIds: e,
		groupIds,
		categoryIds,
		month,
	} = w;
	const back = async (route: string, input: unknown) =>
		undo("budget", await both(`budget.${route}`, input));

	await back("assign", {
		batchId: id(40),
		month,
		mode: "add",
		items: [
			{ id: id(41), envelopeId: e[0], amount: "50" },
			{ id: id(42), envelopeId: e[1], amount: "51" },
		],
	});
	await both("budget.assign", {
		batchId: id(43),
		month,
		mode: "set",
		items: [{ id: id(44), envelopeId: e[2], amount: "900" }],
	});
	await call("budget.month", {});
	await both("budget.undoMovement", {
		id: id(45),
		target: { batchId: id(43) },
	});
	await back("move", {
		id: id(46),
		month,
		from: e[9],
		to: e[10],
		amount: "12",
		kind: "MOVE",
	});
	await back("cover", {
		id: id(47),
		month,
		envelopeId: e[0],
		from: e[9],
		amount: "5",
	});
	await back("reconcile", { id: id(48), bank: "5000" });
	const adjusted = await both("budget.reconcile", { id: id(49), bank: "4000" });
	await both("budget.removeAdjustment", {
		expenseId: adjusted.result?.expenseId ?? id(49),
	});
	await back("carryOverspend", {
		id: id(50),
		envelopeId: await overspent(w),
		amount: "1",
	});
	await both("budget.fixNegative", { batchId: id(51) });

	await both("budget.createEnvelope", {
		id: id(52),
		name: "Bike",
		groupId: null,
		kind: "SAVINGS",
		target: { kind: "SAVINGS", amount: "300", dueDate: "2027-03-01" },
	});
	const renamed = await both("budget.updateEnvelope", {
		id: id(53),
		envelopeId: e[4],
		name: "Other name",
		categoryIds: [categoryIds[4]],
	});
	await both("budget.undoChange", { id: renamed.result?.changeId ?? id(53) });
	await back("setTarget", {
		id: id(54),
		envelopeId: e[5],
		kind: "BILL",
		target: {
			kind: "BILL",
			amount: "80",
			dueDate: "2026-11-20",
			repeat: "MONTHLY",
		},
	});
	await back("mergeEnvelopes", {
		id: id(55),
		intoId: e[11],
		fromIds: [e[12]],
	});
	await back("archiveEnvelope", { id: id(56), envelopeId: e[13] });
	await back("setGroupTarget", {
		groupId: groupIds[0],
		target: { kind: "AMOUNT", amount: "500" },
	});
	await back("setPeriod", { startDay: 5 });
	await both("budget.setPeriod", { rateType: "official" });
	await call("budget.month", {});
	await shares(w);
	await styles(w);
	await call("budget.acknowledgeMonth", { month: w.lastMonth, revision: 1 });
	await call("budget.pause", {});
	await call("budget.welcomeBackState");
	await call("budget.resume", {});
	await both("budget.welcomeBack", { choice: "CATCH_UP" });
	await both("budget.welcomeBack", {
		choice: "SET_HAVE_NOW",
		id: id(57),
		amount: "1000",
	});
	await call("budget.month", {});
}

/** An envelope the last month closed over: made so by an expense far past any plan. */
async function overspent(w: World): Promise<string> {
	const last = await w.call("budget.month", { month: w.lastMonth });
	await w.call("expenses.create", {
		id: w.id(39),
		title: "New roof",
		amount: "90000000",
		currency: w.home,
		date: last.month.from,
		categoryId: w.categoryIds[0],
	});
	const summary = await w.call("budget.monthSummary", { month: w.lastMonth });
	return summary.carryable[0].id;
}

/** The person's own category and envelope on shared costs. */
async function shares({ call, both, undo, ...w }: World): Promise<void> {
	const { shares: found } = await call("budget.unroutedShares", {});
	const share = found[0];
	if (share)
		await undo(
			"budget",
			await both("budget.setShareCategory", {
				transactionId: share.expenseId,
				categoryId: w.categoryIds[2],
			}),
		);
	await undo(
		"budget",
		await both("budget.setProjectRouting", {
			projectId: w.hiddenProjectId,
			routing: "ENVELOPE",
			envelopeId: w.envelopeIds[6],
		}),
	);
	await call("budget.month", {});
}

async function styles(w: World): Promise<void> {
	const { call, both, undo, id, envelopeIds: e } = w;
	const saveFirst = await both("budget.setStyle", {
		id: id(60),
		style: "SAVE_FIRST",
	});
	await call("budget.month", {});
	await undo("budget", saveFirst);
	const limits = await both("budget.setStyle", { id: id(61), style: "LIMITS" });
	await undo(
		"budget",
		await both("budget.setLimit", {
			id: id(62),
			envelopeId: e[3],
			amount: "1234",
			scope: "FROM_NOW_ON",
		}),
	);
	await both("budget.setLimit", {
		id: id(63),
		envelopeId: e[3],
		amount: "50",
		currency: "USD",
		scope: "THIS_MONTH",
	});
	await both("budget.revertLimit", { id: id(64), envelopeId: e[3] });
	await call("budget.month", {});
	await both("budget.setStyle", {
		id: id(65),
		style: "EVERY_DOLLAR",
		haveNow: "1000",
	});
	await both("budget.revertStyle", {});
	await call("budget.month", {});
	void limits;
}
