/**
 * db.sql.ts on a phone. One person's rows in one process: there is no other
 * user to keep out and no second writer to lock against (device-db runs
 * transactions one after another), so the locks only read.
 */
import { deviceAccess } from "@retrospend/device-db";
import type * as sql from "./db.sql";

export const setRlsUser: typeof sql.setRlsUser = async () => {};

export const lockName: typeof sql.lockName = async () => {};

export const holdAccount: typeof sql.holdAccount = async () => {};

export const inSavepoint: typeof sql.inSavepoint = async (
	tx,
	_name,
	work,
	recover,
) => {
	const restore = deviceAccess(tx).view().savepoint();
	try {
		return await work();
	} catch (error) {
		const out = recover(error);
		restore();
		return out;
	}
};

export const lockRows: typeof sql.lockRows = async (
	tx,
	table,
	where,
	columns,
) => {
	const picked = columns ?? ["id"];
	const member = (table[0] as string).toLowerCase() + table.slice(1);
	const { findMany } = (
		tx as unknown as Record<
			string,
			{ findMany(args: object): Promise<never[]> }
		>
	)[member] as { findMany(args: object): Promise<never[]> };
	return findMany({
		where: { [where.by]: { in: where.in }, userId: where.userId },
		select: Object.fromEntries(picked.map((c) => [c, true])),
		orderBy: { id: "asc" },
	});
};
