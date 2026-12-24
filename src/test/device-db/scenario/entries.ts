/** Expenses, income, transfers and recurring templates. */
import type { World } from "./world";

export async function expenses(w: World): Promise<void> {
	const { call, both, undo, id, home, categoryIds } = w;
	const coffee = {
		id: id(2),
		title: "Coffee",
		amount: "12.35",
		currency: "USD",
		date: "2026-10-14",
		categoryId: categoryIds[0],
	};
	const made = await both("expenses.create", coffee);
	await call("expenses.create", coffee);
	const read = await call("expenses.get", { id: coffee.id });
	const edit = {
		...coffee,
		amount: "20.05",
		currency: "EUR",
		date: "2026-08-03",
	};
	const edited = await both("expenses.update", {
		...edit,
		expectedUpdatedAt: read.updatedAt,
	});
	// The stamp it read is gone.
	await call("expenses.update", { ...edit, expectedUpdatedAt: read.updatedAt });
	await call("budget.month", { month: 202608 });
	await undo("expenses", edited);
	// The undo of the edit moved the row, so the create's undo refuses.
	await call("expenses.undo", { token: made.undo });

	const spread = {
		...coffee,
		title: "Course",
		amount: "1200",
		amortizeOver: 4,
	};
	await both("expenses.create", { ...spread, id: id(3) });
	await both("expenses.update", { ...spread, id: id(3), amortizeOver: 6 });
	await call("expenses.previewDelete", { id: id(3) });
	const gone = await call("expenses.delete", { params: { id: id(3) } });
	await undo("expenses", gone);

	const { items } = await call("expenses.list", {
		limit: 40,
		filter: "range=all&kind=expense",
	});
	const own = items
		.map((i: { id: string }) => i.id)
		.filter((x: string) => !x.includes(":"));
	await undo(
		"expenses",
		await both("expenses.bulkCategory", {
			ids: own.slice(0, 3),
			categoryId: categoryIds[1],
		}),
	);
	await undo(
		"expenses",
		await both("expenses.bulkDelete", { ids: own.slice(2, 8) }),
	);
	const homeRow = { ...coffee, id: id(4), currency: home, amount: "99.99" };
	await undo("expenses", await both("expenses.create", homeRow));
	await call("expenses.create", {
		...coffee,
		id: id(5),
		currency: home === "ARS" ? "USD" : "ARS",
		customRate: "1234.5",
		location: "Caf\u00e9 \u00d1and\u00fa",
		description: "two\nlines",
		excludeFromAnalytics: true,
	});
	await call("expenses.list", { limit: 20 });
	await call("expenses.list", { limit: 20, filter: "q=nandu" });
	await call("figures.glance");
}

export async function moves(w: World): Promise<void> {
	const { call, both, undo, id, open } = w;
	const [a, b, c] = open;
	await undo(
		"transfers",
		await both("transfers.create", {
			id: id(10),
			fromAccountId: a.id,
			toAccountId: b.id,
			fromAmount: "10",
			fee: { amount: "1" },
			date: "2026-10-12",
		}),
	);
	await both("transfers.create", {
		id: id(11),
		fromAccountId: null,
		fromCurrency: "USD",
		toAccountId: c.id,
		fromAmount: "99.95",
		date: "2026-10-01",
		note: "found",
	});
	await call("accounts.get", { id: c.id });
	await undo("transfers", await both("transfers.delete", { id: id(11) }));

	const bonus = {
		id: id(12),
		title: "Bonus",
		amount: "500",
		currency: a.currency,
		into: a.id,
		date: "2026-10-10",
	};
	await undo("income", await both("income.create", bonus));
	// Kept in a Wealth account, then moved into the budget from there.
	const outside = open.find(
		(x) => !x.inBudget && !x.type.startsWith("LIABILITY"),
	);
	const kept = {
		...bonus,
		id: id(13),
		currency: outside.currency,
		into: outside.id,
		keep: true,
	};
	await both("income.create", kept);
	await undo("income", await both("income.moveIn", { expenseId: kept.id }));
	await undo("income", await both("income.delete", { id: kept.id }));
	await both("income.moveIn", {
		id: id(14),
		accountId: outside.id,
		units: "1",
	});
	await call("income.create", {
		...bonus,
		id: id(15),
		into: null,
		repeats: { frequency: "MONTHLY", next: "2026-11-10" },
	});
	await call("accounts.list");
}

export async function recurring(w: World): Promise<void> {
	const { call, both, id, categoryIds } = w;
	const undoWith = async (preview: string, route: string, token: string) => {
		await call(`recurring.${preview}`, { token });
		await call(`recurring.${route}`, { token });
	};
	const { items } = await call("recurring.list", {});
	const due = items.filter(
		(x: { state: string; paused: boolean }) =>
			x.state !== "upcoming" && !x.paused,
	);
	for (const item of due.slice(0, 5)) {
		const confirm = {
			id: item.id,
			dueAt: item.dueAt,
			...(item.amountMode === "ask" ? { amount: "50" } : {}),
		};
		const done = await both("recurring.confirm", confirm);
		await undoWith("previewUndo", "undo", done.undo);
		await call("recurring.confirm", confirm);
		// The same period twice.
		await call("recurring.confirm", confirm);
	}
	const gym = {
		id: id(20),
		name: "Gym",
		amount: "30",
		currency: "USD",
		categoryId: categoryIds[0],
		frequency: "MONTHLY",
		nextDueDate: "2026-10-15",
	};
	await both("recurring.create", gym);
	await call("recurring.create", {
		...gym,
		id: id(21),
		nextDueDate: "2026-10-31",
		anchorDay: 31,
	});
	await call("recurring.update", {
		id: gym.id,
		amount: "35",
		frequency: "WEEKLY",
	});
	const got = await call("recurring.get", { id: gym.id });
	const skipped = await both("recurring.skip", {
		id: gym.id,
		dueAt: got.dueAt,
	});
	await undoWith("previewUndoSkip", "undoSkip", skipped.undo);
	const deleted = await both("recurring.delete", { id: gym.id });
	await undoWith("previewUndoDelete", "undoDelete", deleted.undo);
	await call("recurring.summary");
	await call("recurring.list", {});
}
