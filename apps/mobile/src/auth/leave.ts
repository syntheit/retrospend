import { wipeEngineOf } from "@/data/engine-db/sweep";
import { accountScope } from "@/data/scope";
import { phoneStore } from "@/data/sqlite-store";
import type { KeyValueStore } from "@/data/store";
import { getErrorLog } from "@/features/feedback/runtime";
import { emptyUrlCache } from "@/lib/url-cache";
import { keySlot } from "@/protection/key-holder";
import { apns } from "@/push/apns";
import { stopPolling } from "@/push/background";
import { atMost } from "./atMost";
import { type AuthApi, createAuthApi } from "./auth-api";
import { clearAll } from "./clearAll";
import { cancelReminders, clearOutside } from "./outside";
import { endReplaced, forgetReplaced } from "./replaced-session";
import { createTokenStore, type TokenStore } from "./token-store";

// An account leaves this phone: a sign-out, a confirmed discard, and an account
// the server deleted. All of them destroy its key (data/device-store.ts), and
// with it whatever its files hold, before anything that can take time or fail.
// A session the server ended is not one of these: it keeps key and files.
//
// Kept on purpose: that the account was seen protected (protection/state.ts)
// and that its email signs in with keys (sign-in-secret.ts). Without them a
// server could say "not protected" to whoever signs in next.

/** How long the token waits for the server to hear of the sign-out. */
const SERVER_MS = 5000;

/**
 * `left`: something of the account could not be destroyed; that is noted, and
 * the next start goes on with it. `unsent`: nothing happened, there are changes
 * to ask about first.
 */
export type SignedOut = "done" | "left" | "unsent";

/** A session on this phone: whose it is, null when nobody can say, and what holds its secrets. */
interface Leaving {
	baseUrl: string;
	meId: string | null;
	tokens: TokenStore;
	authApi: AuthApi;
}

/**
 * Takes the account off this phone. `may` is asked in the very step that ends
 * its store, so nothing can be saved between the last count and the end. `left`
 * runs once the data is out of reach. Only then does the server hear of it, and
 * nothing here waits for it for long or depends on its answer: it ends the
 * session and drops this phone from Push with it.
 */
export async function leave(
	{ baseUrl, meId, tokens, authApi }: Leaving,
	may?: (durable: KeyValueStore) => Promise<boolean>,
	left: () => unknown = () => {},
): Promise<SignedOut> {
	const scope = meId && accountScope(baseUrl, meId);
	let failure: unknown = null;
	try {
		if (scope && !(await phoneStore.destroyAccount(scope, may)))
			return "unsent";
		if (!scope) await phoneStore.leaveUnmoved(baseUrl);
	} catch (error) {
		failure = error;
	}
	// Before anything waits: a reminder fires, and a share opens, for whoever
	// holds the phone next.
	const outside = clearOutside();
	outside.catch(() => undefined);
	await left();
	// What the app recorded belongs to the person who was using it. Before the
	// rest, so what fails there is still there to report.
	await clearAll([getErrorLog().clear()]);
	// The server may never hear of this, or hold a device of an earlier session:
	// from here the system shows none of its pushes. Whoever turns Push on next,
	// or has it on, registers again (push/control.ts).
	void apns.unregister().catch(() => undefined);
	if (failure) await clearAll([Promise.reject(failure)]);
	await atMost(
		SERVER_MS,
		Promise.all([authApi.signOut(), endReplaced(baseUrl, authApi, null)]),
	);
	// A server older than the no-store header lets the phone keep what it
	// answered just now.
	await emptyUrlCache();
	const session = await clearAll([
		tokens.clear(),
		forgetReplaced(baseUrl),
		authApi.clearLocal(),
		// Every key goes, even one whose set the server lost: the person asked.
		keySlot.wipe(null),
		meId && wipeEngineOf(baseUrl, meId),
		outside,
	]);
	await clearAll([
		scope && !session && phoneStore.noteLeft(scope),
		phoneStore.setSignedIn(null),
		stopPolling(),
	]);
	return !failure && session ? "done" : "left";
}

/**
 * Goes on with what an earlier leaving could not destroy, or was killed in.
 * The token and the keys of a server are whoever's signed in there now, so
 * they go only when that is nobody else. Answers the servers whose session
 * still cannot be ended: nobody opens it.
 */
export async function finishLeaving(): Promise<ReadonlySet<string>> {
	const stuck = new Set<string>();
	for (const scope of await phoneStore.leftAccounts()) {
		const at = scope.lastIndexOf("|");
		const [baseUrl, meId] = [scope.slice(0, at), scope.slice(at + 1)];
		const who = await phoneStore.signedInAs();
		if (who && accountScope(who.baseUrl, who.meId) !== scope) {
			await clearAll([
				phoneStore.destroyAccount(scope),
				wipeEngineOf(baseUrl, meId),
				// Whoever is signed in sets theirs again when their store opens.
				cancelReminders(),
			]);
			continue;
		}
		const tokens = createTokenStore(baseUrl);
		const authApi = createAuthApi(baseUrl, tokens);
		if ((await leave({ baseUrl, meId, tokens, authApi })) !== "done")
			stuck.add(baseUrl);
	}
	await clearAll([phoneStore.sweepLeft()]);
	return stuck;
}
