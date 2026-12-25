import type { RetrospendClient } from "@retrospend/api-client";
import { durablePart, markerOf } from "@retrospend/device-account/durable-part";
import { holdsPeriod } from "@retrospend/device-sync/action-log";
import { accountScope } from "@/data/scope";
import { accountStore } from "@/data/sqlite-store";
import { heavy } from "./account-session";
import { type KeyAccount, keyHolderFor } from "./key-holder";
import { protectionState } from "./state";

type Account = KeyAccount & { api: RetrospendClient };

/** The account on a phone that holds no keys of it, and whether it is still in a protection period. Null while there are keys, or none can tell; rejects when its store cannot be read. */
async function withoutKeys(account: Account) {
	// Keys that are here may be the last copy.
	if ((await keyHolderFor(account).load()) !== "none") return null;
	const scope = accountScope(account.baseUrl, account.userId);
	const store = await accountStore(scope);
	if (!store) return null;
	const part = durablePart(store.durable, scope);
	return {
		scope,
		part,
		opened: { ...account, store },
		isInPeriod: await holdsPeriod(part),
	};
}

/**
 * Whether the person may be asked to end protection on this phone, which has no
 * keys while the server says that it has none either. A server can bring any
 * phone there: it ends the session, and answers 404. So a phone that is still
 * in a period needs the period's own receipt (device-sync, period.ts), as for a
 * turn-off made elsewhere. Only one that holds no period has nothing but the
 * person's word. Rejects when it cannot be told, which is a no.
 */
export async function canEndWithoutKeys(account: Account): Promise<boolean> {
	const mine = await withoutKeys(account);
	if (!mine) return false;
	return !mine.isInPeriod || heavy().isProvenOff(mine.opened);
}

/**
 * Ends protection on this phone, under the rule of `canEndWithoutKeys`, which it
 * checks itself. Only a person's confirm calls it, never a server's answer.
 * False, or a rejection: nothing changed. With the receipt, what only this phone
 * has goes to the server first, and its rows go when the app opens
 * (switching.ts, `resumable`).
 */
export async function endProtectionWithoutKeys(
	account: Account,
): Promise<boolean> {
	const mine = await withoutKeys(account);
	if (!mine) return false;
	if (mine.isInPeriod) {
		if (!(await heavy().sendWithoutKeys(mine.opened)).ok) return false;
		await markerOf(mine.part).set({ flow: "off" });
	}
	await protectionState.turnedOff(mine.scope);
	return true;
}
