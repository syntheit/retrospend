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
	const { title, amount, currency, date } = coffee;
	await call("expenses.duplicates", {
		title: title.toUpperCase(),
		amount,
		currency,
		date,
	});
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
	// Out of this month's spending, with a category that is held out of it.
	await call("expenses.create", { ...homeRow, id: id(6) });
	await call("categories.create", {
		id: id(7),
		name: "Work",
		color: "teal",
		excludeByDefault: true,
	});
	await undo(
		"expenses",
		await both("expenses.bulkCategory", {
			ids: [id(6)],
			categoryId: id(7),
		}),
	);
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
	await call("expenses.titleSuggestions", { q: "cof" });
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
	// Dated before the balance `b` was given today, which already had it.
	await both("transfers.create", {
		id: id(16),
		fromAccountId: a.id,
		toAccountId: b.id,
		fromAmount: "25",
		date: "2026-10-02",
	});
	await call("accounts.netWorth", { days: 30, changeDays: 30 });
	for (const x of [a, b]) await call("accounts.get", { id: x.id });
	await counted(w);

	const bonus = {
		id: id(12),
		title: "Bonus",
		amount: "500",
		currency: a.currency,
		into: a.id,
		date: "2026-10-10",
	};
	await undo("income", await both("income.create", bonus));
	// Kept in a Wealth account that holds plenty, then moved into the budget from there.
	const outside = open.find(
		(x) =>
			!x.inBudget &&
			!x.type.startsWith("LIABILITY") &&
			x.balance.minor > 5_000_000,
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

/** Money the budget counts in accounts outside it: it follows a transfer, and comes back with its delete. */
async function counted({ call, both, undo, id, home }: World): Promise<void> {
	const [from, to] = [id(100), id(101)];
	const read = async () => {
		for (const x of [from, to]) await call("accounts.get", { id: x });
	};
	for (const [i, x] of [from, to].entries())
		await call("accounts.create", {
			id: x,
			name: `Pot ${i}`,
			type: "INVESTMENT",
			currency: home,
			balance: "100",
			isLiquid: true,
			inBudget: false,
		});
	await call("income.create", {
		id: id(102),
		title: "Gift",
		amount: "60",
		currency: home,
		into: from,
		keep: false,
		date: "2026-10-05",
	});
	// 50 of the 60 counted go along: 10 of 110 and 50 of 150 are counted.
	// parity.pg.test.ts names what each read must say.
	const moved = { id: id(103) };
	await both("transfers.create", {
		...moved,
		fromAccountId: from,
		toAccountId: to,
		fromAmount: "50",
		date: "2026-10-06",
	});
	await read();
	// `to` keeps its own 100, none of it counted: the delete must release the 50.
	const back = await both("transfers.delete", moved);
	await read();
	await undo("transfers", back);
	await read();
	// `from` falls to -90. The delete gives it 50 back, all counted, and it holds -40: none can be.
	await call("transfers.create", {
		id: id(104),
		fromAccountId: from,
		toAccountId: null,
		toCurrency: home,
		fromAmount: "200",
		date: "2026-10-07",
	});
	await both("transfers.delete", moved);
	await read();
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
