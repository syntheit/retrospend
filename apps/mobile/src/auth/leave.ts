import { wipeEngineOf } from "@/data/engine-db/sweep";
import { accountScope } from "@/data/scope";
import { phoneStore } from "@/data/sqlite-store";
import { keySlot } from "@/protection/key-holder";
import { stopPolling } from "@/push/background";
import { type AuthApi, createAuthApi } from "./auth-api";
import { clearAll } from "./clearAll";
import { createTokenStore } from "./token-store";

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

async function atMost(ms: number, work: Promise<void>): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const enough = new Promise<void>((done) => {
		timer = setTimeout(done, ms);
	});
	await Promise.race([work.catch(() => undefined), enough]);
	clearTimeout(timer);
}

/**
 * Takes the account off this phone. `meId` is null when nobody can say whose
 * session it is. `left` runs as soon as the data is out of reach. False when
 * something of it could not be destroyed: that is noted, and the next start
 * goes on with it.
 */
export async function leave(
	{ baseUrl, meId }: { baseUrl: string; meId: string | null },
	authApi: AuthApi,
	left: () => void = () => {},
): Promise<boolean> {
	const scope = meId && accountScope(baseUrl, meId);
	const data = await clearAll([
		scope ? phoneStore.destroyAccount(scope) : phoneStore.leaveUnmoved(baseUrl),
	]);
	left();
	// The server hears of it with the token, so before that goes.
	await atMost(SERVER_MS, authApi.signOut());
	const session = await clearAll([
		createTokenStore(baseUrl).clear(),
		authApi.clearLocal(),
		// Every key goes, even one whose set the server lost: the person asked.
		keySlot.wipe(null),
		meId && wipeEngineOf(baseUrl, meId),
	]);
	await clearAll([
		scope && !session && phoneStore.noteLeft(scope),
		phoneStore.setSignedIn(null),
		stopPolling(),
	]);
	return data && session;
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
			]);
			continue;
		}
		const authApi = createAuthApi(baseUrl, createTokenStore(baseUrl));
		if (!(await leave({ baseUrl, meId }, authApi))) stuck.add(baseUrl);
	}
	await clearAll([phoneStore.sweepLeft()]);
	return stuck;
}
