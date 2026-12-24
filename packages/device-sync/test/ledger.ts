/** What the tests of money ask of a phone, whatever they do to it. */
import type { Phone, SealedRow, World } from "./world";

export const START_BALANCE = 1000;

export const spend = (w: World, title: string, amount: string) => ({
	title,
	amount,
	currency: "ARS",
	date: "2026-12-24",
	accountId: w.id.cash,
});
export const balanceOf = (phone: Phone, id: string) =>
	phone.read<string>("accounts.balance", { id });

const of = (rows: SealedRow[], table: string) =>
	rows.filter((r) => r.table === table).map((r) => r.row);

/** Every account's stored balance beside what its legs say it is. `opened`: what an account made in the test began with. */
export async function books(
	phone: Phone,
	opened: Readonly<Record<string, number>> = {},
): Promise<Record<string, [stored: number, byLegs: number]>> {
	const rows = Object.values(await phone.rows());
	const legs = of(rows, "AccountLeg");
	return Object.fromEntries(
		of(rows, "AssetAccount").map((account) => {
			const sign = String(account.type).startsWith("LIABILITY_") ? -1 : 1;
			const moved = legs
				.filter((leg) => leg.accountId === account.id)
				.reduce((sum, leg) => sum + Number(leg.amount), 0);
			const id = String(account.id);
			const start = opened[id] ?? START_BALANCE;
			return [id, [Number(account.balance), start + sign * moved]];
		}),
	);
}
export const titles = async (phone: Phone) =>
	of(Object.values(await phone.rows()), "Expense")
		.map((row) => String(row.title))
		.sort();
