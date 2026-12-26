// Whose a session is. The one owner of the rule that an answer of the server
// about "me" counts only for the person who is signed in: a token never changes
// its account, and which account it is the phone wrote down (device-store.ts
// `SignedIn`). Without it a server could name another id, with protection off,
// and the phone would go on as that one: the keys gone, the next entry readable.
// Every GET /me of a session passes here (account-api.ts `whoIs`), so nothing
// behind it (session.tsx, session-secret.ts, state.ts) hears of anybody else.
import { accountScope, isAbout } from "@/data/scope";
import { phoneStore } from "@/data/sqlite-store";
import { protectionState } from "@/protection/state";
import { tokenTag } from "./token-store";

/** The server names somebody else than the token's account. No status: it is no answer, and ends no session. */
export class NotTheirAnswer extends Error {
	override readonly name = "NotTheirAnswer";
}
/** Nothing on this phone says whose the token is, and it may not take the server's word: only signing in again tells. */
export class OwnerNotKnown extends Error {
	override readonly name = "OwnerNotKnown";
}

/** A sign-in the server just took. `meId`: who was signed in while it was made, who only proves who they are. */
export type SigningIn = { meId: string | null };

/** The account this phone wrote down for this very token, or null. Rejects when that cannot be read. */
export async function notedOwner(
	baseUrl: string,
	token: string,
): Promise<string | null> {
	const who = await phoneStore.signedInAs();
	return who?.baseUrl === baseUrl && who.token === tokenTag(token)
		? who.meId
		: null;
}

/**
 * Throws unless `answer`, which the server gave for `token`, may say who is
 * signed in. `proved`: whose the token was in an earlier answer of this run.
 *
 * Where nothing is written down for the token (a sign-in the app died in, a
 * damaged file, an older build) the server is believed as it always was, but
 * not on a phone that ever held a protected account: there only an account it
 * knows as protected is taken, which stays protected whatever the server says.
 */
export async function mustBeTheirs(
	{ baseUrl, token }: { baseUrl: string; token: string },
	answer: unknown,
	proved: string | null,
	signingIn: SigningIn | null,
): Promise<void> {
	const about = (meId: string) => isAbout(answer, accountScope(baseUrl, meId));
	const owner =
		(await notedOwner(baseUrl, token)) ?? proved ?? signingIn?.meId ?? null;
	if (owner !== null) {
		if (about(owner)) return;
		throw new NotTheirAnswer("The answer is about another account");
	}
	const { id } = (answer ?? {}) as { id?: unknown };
	if (typeof id !== "string" || id === "")
		throw new NotTheirAnswer("The answer names nobody");
	if (signingIn || !(await protectionState.everOn())) return;
	// An older build wrote down who it is, and not for which token.
	const who = await phoneStore.signedInAs();
	if (who?.baseUrl === baseUrl && !who.token && about(who.meId)) return;
	const scope = accountScope(baseUrl, id);
	if ((await protectionState.load(scope)) !== "protected")
		throw new OwnerNotKnown("Nobody can say whose the session is");
}
