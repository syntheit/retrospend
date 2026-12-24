/** Accounts: each write previewed, made and taken back. */
import type { World } from "./world";

export async function accounts(w: World): Promise<void> {
	const { call, both, undo, id, open } = w;
	const bank = {
		id: id(1),
		name: "New bank",
		type: "CASH",
		currency: "USD",
		balance: "1234.56",
		isLiquid: true,
		inBudget: true,
	};
	const made = await both("accounts.create", bank);
	await call("accounts.create", bank);
	await call("accounts.get", { id: bank.id });
	await undo("accounts", made);
	// A token works once.
	await call("accounts.undo", { token: made.undo });
	await call("accounts.list");

	for (const [i, a] of open.slice(0, 3).entries()) {
		const change = await both("accounts.updateBalance", {
			id: a.id,
			balance: "777",
			expectedVersion: a.version,
		});
		// The second stays, and a transfer dated before it moves it (entries.ts).
		if (i !== 1) await undo("accounts", change);
	}
	await call("accounts.updateBalance", {
		id: open[1].id,
		balance: "1",
		expectedBalance: "2",
	});

	const [, , , a, b] = open;
	await undo(
		"accounts",
		await both("accounts.setRateType", {
			id: a.id,
			rateType: "official",
			from: "2026-10-01",
		}),
	);
	await undo(
		"accounts",
		await both("accounts.update", {
			id: a.id,
			name: "New name",
			type: a.type,
			currency: a.currency,
			balance: "42",
			isLiquid: true,
			inBudget: false,
		}),
	);
	await undo("accounts", await both("accounts.close", { id: a.id }));
	await both("accounts.close", { id: a.id });
	await call("accounts.list");
	await undo("accounts", await both("accounts.reopen", { id: a.id }));
	await both("accounts.reopen", { id: a.id });
	const gone = await both("accounts.delete", { id: b.id });
	await call("accounts.summary");
	await undo("accounts", gone);
	const debt = open.find((x) => x.type.startsWith("LIABILITY"));
	await undo(
		"budget",
		await both("budget.setDebtTerms", {
			assetAccountId: debt.id,
			aprPercent: "31.5",
			minimum: "20",
			dueDay: 9,
		}),
	);

	await call("accounts.setDefault", { currency: a.currency, accountId: a.id });
	await call("accounts.defaults");
	await call("accounts.setOrder", {
		order: open.map((x) => x.id).reverse(),
	});
	await call("accounts.setOrder", { sort: "name" });
	await call("accounts.order");
	await call("accounts.netWorth", {});
	await call("accounts.summary");
}
