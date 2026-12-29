// Ending protection on this phone by the person's word, where a turn-off made
// elsewhere cannot be proved to it. Only their own tap comes here: no start of
// the app, no sync and no run that goes on calls it.
import type { RetrospendClient } from "@retrospend/api-client";
import { durablePart, markerOf } from "@retrospend/device-account/durable-part";
import type { Ended } from "@retrospend/device-account/end-period";
import { holdsPeriod } from "@retrospend/device-sync/action-log";
import { createOutbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import { accountStore } from "@/data/sqlite-store";
import { toBeSent } from "@/data/sync";
import { entryOutbox } from "@/features/entry/send";
import { heavy } from "./account-session";
import { type KeyAccount, keyHolderFor } from "./key-holder";
import { protectionState } from "./state";

type Account = KeyAccount & { api: RetrospendClient };

/**
 * What of the account is on this phone, when its protection may end here by the
 * person's word. Null when it may not; rejects when that cannot be told, which
 * is a no.
 *
 * A server can bring any phone here: it ends the session, says OFF, and says
 * that it has no keys or lets the sign-in open them. So:
 * - without keys here, a phone that is in a period needs that period's own
 *   receipt (device-sync, period.ts), as for a turn-off made elsewhere. One
 *   that holds no period has nothing but the person's word.
 * - with keys, only a phone in no period, that has heard OFF in this run: it
 *   signed in anew, or it left its period for a vault that was turned off before
 *   its first pull. Rows it holds all the same are set aside first, and a record
 *   it could not read is a no. In a period its way is `sendOn` (switching.ts),
 *   which asks for the receipt.
 * - without a period, none with a change that waits in its own store: it is
 *   sent on only with a receipt, and would be gone. A refused or set-aside one
 *   stays on the phone, so it is no reason to refuse. What is written on a phone
 *   that signed in anew waits in the outbox, and goes. Signing out warns of the
 *   change.
 */
async function endable(account: Account) {
	const keys = await keyHolderFor(account).load();
	// Keys that are not the server's may be the last copy.
	if (keys !== "none" && keys !== "ready") return null;
	const hasKeys = keys === "ready";
	const scope = accountScope(account.baseUrl, account.userId);
	const store = await accountStore(scope);
	if (!store) return null;
	const part = durablePart(store.durable, scope);
	const opened = { ...account, store };
	const isInPeriod = await holdsPeriod(part);
	const mine = { scope, part, opened, isInPeriod, hasKeys };
	if (!isInPeriod && (await heavy().waitingOf(opened)) > 0) return null;
	if (hasKeys)
		return protectionState.saidOff(scope) && (await heavy().endsByWord(opened))
			? mine
			: null;
	return !isInPeriod || (await heavy().isProvenOff(opened)) ? mine : null;
}

/**
 * What the person may be asked to end protection on this phone with, or null
 * when that can't be offered (`endable`). `waiting`: the changes of this phone
 * that go to the server then.
 */
export async function offerToEnd(
	account: Account,
): Promise<{ waiting: number } | null> {
	const mine = await endable(account);
	if (!mine) return null;
	const { durable } = mine.opened.store;
	const outbox = entryOutbox(createOutbox(durable, mine.scope));
	const queued = toBeSent(await outbox.all());
	return { waiting: queued + (await heavy().sendableOf(mine.opened)) };
}

/**
 * Ends protection on this phone, under the rule of `endable`, which it checks
 * itself. `proof`: what `keySlot.takeProof` gave for the password typed for this
 * very tap, which a phone with keys needs. Null, or a rejection: nothing
 * changed. With the receipt, what only this phone has goes to the server first,
 * and its rows go when the app opens (switching.ts, `resumable`).
 */
export async function endProtectionHere(
	account: Account,
	proof: string | null,
): Promise<Ended | null> {
	let mine = await endable(account);
	if (!mine) return null;
	if (mine.hasKeys) {
		if (proof === null) return null;
		// Asked now, and what the phone holds looked at once more after it: a
		// period or a record may have come in meanwhile.
		await account.api.platform.me();
		mine = await endable(account);
		if (!mine) return null;
	}
	const { opened, isInPeriod } = mine;
	const end = isInPeriod
		? await heavy().sendWithoutKeys(opened)
		: await heavy().endByWord(opened);
	if (!end.ok) return null;
	// From here on the next start finishes it.
	await markerOf(mine.part).set({ flow: "off" });
	await protectionState.turnedOff(mine.scope);
	return end.ended;
}
