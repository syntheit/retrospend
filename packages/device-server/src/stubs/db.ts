/**
 * `db` is the database of the run in progress, so code that imports the global
 * client and code that is handed the caller's reach the same rows. Outside a
 * run it throws.
 */

import { markEpochActive } from "~/server/crypto/epoch";
import type { db as serverDb } from "~/server/db";
import { registerClient } from "~/server/db-tx";
import { unlessStuck } from "../turns";
import { neverFunction, neverValue } from "./never";

let current: object | null = null;

export async function withDb<T>(
	client: object,
	work: () => Promise<T>,
): Promise<T> {
	current = client;
	try {
		return await work();
	} finally {
		current = null;
	}
}

export const db = new Proxy({} as typeof serverDb, {
	get(_target, key) {
		if (!current) throw new Error("No run in progress");
		return key === "$transaction" ? transact : Reflect.get(current, key);
	},
});

type Work = (tx: unknown) => Promise<unknown>;

/**
 * Transactions take turns (packages/device-db), so one opened on the database
 * inside another would wait for it forever. Postgres gives it a connection of
 * its own; here it is refused, and the code should pass its `tx` on.
 */
function transact(work: Work): Promise<unknown> {
	const { $transaction } = current as {
		$transaction(work: Work): Promise<unknown>;
	};
	let tx: unknown;
	return unlessStuck(
		"A transaction",
		(turn) =>
			$transaction((own) => {
				tx = own;
				return turn();
			}),
		() => work(tx),
	);
}

registerClient(db, () => ({ client: db, ready: async () => {} }));

// The searches then read rows through the models and match in code, as they do
// on a server whose text is sealed, instead of asking SQL.
markEpochActive();

export const createUserScopedDb = neverFunction("createUserScopedDb");
export const keystoreDb = neverValue("keystoreDb");
export const instanceTextKeys = neverFunction("instanceTextKeys");
