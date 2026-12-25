// Signing in again while signed in leaves the session before it alive on the
// server, which the phone holds no token for any more. So that token is kept
// aside until the server ended its session: right after the new one stands, at
// each start, and once more when nobody is signed in any longer, after which
// nothing of it stays here. An item that cannot be read counts as none: it
// never stands in the way of a sign-in or of an account that leaves.
import { serverKey } from "@/lib/origin-key";
import { destroyItem, saveItem } from "@/lib/secure-items";
import { secureStore } from "@/lib/secure-store";
import { serial } from "@/protection/serial";
import { atMost } from "./atMost";
import type { AuthApi } from "./auth-api";
import { withTimeout } from "./sign-in-secret";

const nameOf = (baseUrl: string) => `retrospend.replaced.${serverKey(baseUrl)}`;
const inTurn = serial();
/** How long the old session waits for the new one to take over the pushes. */
const FIRST_MS = 3000;
const SERVER_MS = 5000;

async function read(baseUrl: string): Promise<string[]> {
	try {
		const text = await secureStore.getItemAsync(nameOf(baseUrl));
		return text ? (JSON.parse(text) as string[]) : [];
	} catch {
		return [];
	}
}
/** One change at a time; nothing here waits for the server in between. */
const change = (
	baseUrl: string,
	next: (tokens: string[]) => string[],
): Promise<void> =>
	inTurn(async () => {
		const tokens = next(await read(baseUrl));
		if (tokens.length > 0)
			await saveItem(nameOf(baseUrl), JSON.stringify(tokens));
		else await destroyItem(nameOf(baseUrl));
	});

/** Before a sign-in that may replace it. */
export const noteReplaced = (baseUrl: string, token: string): Promise<void> =>
	change(baseUrl, (tokens) => [...new Set([...tokens, token])]);

/** The sign-in replaced nothing: this one stays in use. */
export const takeOff = (baseUrl: string, token: string): Promise<void> =>
	change(baseUrl, (tokens) => tokens.filter((t) => t !== token));

/**
 * Ends the sessions kept aside, but for the one in use: a sign-in that came to
 * nothing replaced none. `first` runs before any ends, and may take
 * `FIRST_MS`: this phone's push registration belongs to the session that made
 * it, and has to be the new one's by then.
 */
export async function endReplaced(
	baseUrl: string,
	authApi: Pick<AuthApi, "endSession">,
	inUse: string | null,
	first: () => Promise<unknown> = async () => undefined,
): Promise<void> {
	const others = (await read(baseUrl)).filter((token) => token !== inUse);
	if (others.length === 0) return;
	await atMost(FIRST_MS, first());
	const ends = await Promise.allSettled(
		others.map((token) => withTimeout(() => authApi.endSession(token))),
	);
	const isOver = new Set(
		others.filter((_, i) => ends[i]?.status === "fulfilled"),
	);
	// Of what is there by now: a sign-out may have taken it all away.
	if (isOver.size > 0)
		await change(baseUrl, (tokens) => tokens.filter((t) => !isOver.has(t)));
}

/** Nobody is signed in any more: deleted without a look at what it holds. */
export const forgetReplaced = (baseUrl: string): Promise<void> =>
	inTurn(() => destroyItem(nameOf(baseUrl)));

/** Tells the server once more, for a short while, and forgets them whatever it says. */
export async function dropReplaced(
	baseUrl: string,
	authApi: Pick<AuthApi, "endSession">,
): Promise<void> {
	await atMost(SERVER_MS, endReplaced(baseUrl, authApi, null));
	await forgetReplaced(baseUrl);
}
