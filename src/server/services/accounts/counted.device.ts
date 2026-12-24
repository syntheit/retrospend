/** counted.sql.ts on a phone. */
import { deviceAccess, put, type Row } from "@retrospend/device-db";
import { cappedCounted } from "@retrospend/domain/accounts/places";
import { Dec, type Decimal, dec } from "@retrospend/domain/precise-decimal";
import type { Prisma } from "~prisma";
import type * as sql from "./counted.sql";

function setCounted(
	tx: Prisma.TransactionClient,
	accountId: string,
	next: (account: Row) => Decimal,
): void {
	deviceAccess(tx).write((view) => {
		const account = view.table("AssetAccount").rows.get(accountId);
		if (account)
			view.statement(() =>
				put(view, "AssetAccount", account, { countedUnits: next(account) }),
			);
	});
}

export const releaseCounted: typeof sql.releaseCounted = async (
	tx,
	accountId,
	units,
) =>
	setCounted(tx, accountId, (a) =>
		Dec.max(0, dec(String(a.countedUnits)).minus(String(units))),
	);

export const capCounted: typeof sql.capCounted = async (tx, accountId) =>
	setCounted(tx, accountId, (a) =>
		cappedCounted(
			a.type as string,
			dec(String(a.countedUnits)),
			dec(String(a.balance)),
		),
	);
