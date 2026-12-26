import type { Me } from "@retrospend/api-contract";
import type { TokenStore } from "./token-store";

// Opening the app with a token on the phone. The server decides whether the
// session still lives; with no connection the cached profile keeps the app
// usable offline (the phone is offline-first, so a train tunnel is not a
// sign-out).

export const ME_CACHE = { name: "me", schema: 1 } as const;

export type Restored =
	| { status: "signedOut"; expired: boolean }
	| {
			status: "signedIn";
			me: Me | null;
			offline: boolean;
			/** When the cached profile was fetched; set while offline. */
			offlineSince: string | null;
	  };

export type FetchMe =
	/** `token`: the one it was asked with, so whose it is. */
	| { ok: true; me: Me; token: string }
	/** `notTheirs`: the answer was about another account, so there is none. */
	| { ok: false; reason: "unauthorized" | "offline" | "notTheirs" };

/** The signed-in account's profile as the phone keeps it, so it is readable offline. */
export interface ProfilePort {
	/** Null when none is kept for whoever this token belongs to. */
	read(token: string): Promise<{ me: Me; fetchedAt: string } | null>;
	write(answer: { me: Me; token: string }): Promise<void>;
}

export async function restoreSession(deps: {
	tokens: Pick<TokenStore, "get">;
	fetchMe: () => Promise<FetchMe>;
	profile: ProfilePort;
	/** The server ended the session: drops the token and what else goes with it. */
	ended: () => Promise<void>;
}): Promise<Restored> {
	const token = await deps.tokens.get();
	if (!token) return { status: "signedOut", expired: false };
	const result = await deps.fetchMe();
	if (result.ok) {
		await deps.profile.write(result);
		return {
			status: "signedIn",
			me: result.me,
			offline: false,
			offlineSince: null,
		};
	}
	if (result.reason === "unauthorized") {
		await deps.ended();
		return { status: "signedOut", expired: true };
	}
	const cached = await deps.profile.read(token);
	return {
		status: "signedIn",
		me: cached?.me ?? null,
		offline: true,
		offlineSince: cached?.fetchedAt ?? null,
	};
}

/** How long a cold start with no cached profile waits for the server. */
export const OPEN_TIMEOUT_MS = 4000;

export interface Opening {
	/** What the app shows now. */
	first: Restored;
	/**
	 * What the server says once it answers, or null when `first` already is
	 * that. A session the server ended arrives here as signedOut.
	 */
	settled: Promise<Restored | null>;
}

/**
 * Opening the app. With a token and a cached profile the app opens signed in
 * from the cache at once and the server's answer follows in `settled`; the
 * phone is offline-first, so a slow network is not a reason to wait. With a
 * token and no cache it waits for the server, but only `timeoutMs`; after
 * that it opens offline and the answer still follows.
 */
export async function openSession(
	deps: Parameters<typeof restoreSession>[0] & { timeoutMs?: number },
): Promise<Opening> {
	const token = await deps.tokens.get();
	if (!token) {
		return {
			first: { status: "signedOut", expired: false },
			settled: Promise.resolve(null),
		};
	}
	const cached = await deps.profile.read(token);
	// Nobody waits on the check once the app is open; a failure is no answer.
	const check = restoreSession(deps);
	const later = check.catch((): Restored | null => null);
	if (cached) {
		return {
			first: {
				status: "signedIn",
				me: cached.me,
				offline: false,
				offlineSince: null,
			},
			settled: later,
		};
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const early = await Promise.race([
		check,
		new Promise<null>((resolve) => {
			timer = setTimeout(
				() => resolve(null),
				deps.timeoutMs ?? OPEN_TIMEOUT_MS,
			);
		}),
	]);
	clearTimeout(timer);
	if (early) return { first: early, settled: Promise.resolve(null) };
	return {
		first: { status: "signedIn", me: null, offline: true, offlineSince: null },
		settled: later,
	};
}
