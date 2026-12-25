// Signing in again while signed in leaves the session before it alive on the
// server, which the phone holds no token for any more. So that token is kept
// aside until the server ended its session: right after the new one stands,
// and once more at the sign-out, after which nothing of it stays here.
import { serverKey } from "@/lib/origin-key";
import { destroyItem, saveItem } from "@/lib/secure-items";
import { secureStore } from "@/lib/secure-store";
import { serial } from "@/protection/serial";
import type { AuthApi } from "./auth-api";
import { withTimeout } from "./sign-in-secret";

const nameOf = (baseUrl: string) => `retrospend.replaced.${serverKey(baseUrl)}`;
const inTurn = serial();

async function read(baseUrl: string): Promise<string[]> {
	const text = await secureStore.getItemAsync(nameOf(baseUrl));
	return text ? (JSON.parse(text) as string[]) : [];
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

/** Ends the sessions kept aside, but for the one in use: a sign-in that came to nothing replaced none. */
export async function endReplaced(
	baseUrl: string,
	authApi: Pick<AuthApi, "endSession">,
	inUse: string | null,
): Promise<void> {
	const others = (await read(baseUrl)).filter((token) => token !== inUse);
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

/** The account leaves this phone. */
export const forgetReplaced = (baseUrl: string): Promise<void> =>
	change(baseUrl, () => []);
