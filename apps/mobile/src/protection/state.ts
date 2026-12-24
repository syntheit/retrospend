// Whether an account has Advanced protection on, as this phone knows it. The
// one owner on the phone: the unlock screen, the background poster and the API
// client ask here and nowhere else.
//
// The answer comes from GET /me (`protection`, sent to the app's own sessions).
// ON is sticky: once the phone has seen it, no later answer takes it back. The
// phone does not yet hold back plain rows on the strength of it: a server that
// starts saying OFF still gets the writes the app sends. That hold belongs in
// the client factory (createAccountApi, auth/account-api.ts) and is not built;
// until it is, only the unlock screen and the poster act on this answer. It is
// kept in its own keystore item per account, which sign-out, an ended session,
// an account switch and the key sweep all leave alone, because the outbox
// outlives a session too. Only `turnedOff` clears it.
import { isProtected } from "@retrospend/api-contract/protection-state";
import { isSessionEnded } from "@/auth/errors";
import { scopeIsOf } from "@/data/scope";
import { sha256Hex } from "@/lib/origin-key";
import { secureStore } from "@/lib/secure-store";
import { serial } from "./serial";

/**
 * `unknown`: the phone has never been told, or cannot read what it kept. A
 * caller that would send personal data treats it as protected.
 */
export type Protection = "protected" | "unprotected" | "unknown";

/** What of the profile says it. A server from before the field cannot turn protection on. */
type Answer = { protection?: unknown };
type Profile = Answer & { id: string };

type Store = Pick<typeof secureStore, "getItemAsync" | "setItemAsync">;

const itemOf = (scope: string) =>
	`retrospend_protection_${sha256Hex(scope).slice(0, 32)}`;

const readingOf = (value: unknown): Protection =>
	isProtected(value) ? "protected" : "unprotected";

/** `scope` is the account as `accountScope` (data/scope.ts) writes it. */
export function createProtectionState(store: Store) {
	const known = new Map<string, Protection>();
	const listeners = new Set<() => void>();
	const inTurn = serial();

	function settle(scope: string, value: Protection): Protection {
		if (known.get(scope) !== value) {
			known.set(scope, value);
			for (const tell of [...listeners]) tell();
		}
		return value;
	}

	/** What was kept, with the item's text; a keystore that cannot be read throws. */
	async function kept(scope: string): Promise<string | null> {
		return known.get(scope) === "protected"
			? "ON"
			: store.getItemAsync(itemOf(scope));
	}

	return {
		/** The last answer without waiting; null until `load` or `learn` has run. */
		peek: (scope: string): Protection | null => known.get(scope) ?? null,

		/** The last answer the phone kept, for when the server has not answered. */
		load: (scope: string): Promise<Protection> =>
			inTurn(async () => {
				const have = known.get(scope);
				if (have && have !== "unknown") return have;
				try {
					const value = await kept(scope);
					return settle(scope, value === null ? "unknown" : readingOf(value));
				} catch {
					return settle(scope, "unknown");
				}
			}),

		/** Takes a fresh GET /me answer in. */
		learn: (scope: string, me: Answer): Promise<Protection> =>
			inTurn(async () => {
				if (me.protection !== undefined && isProtected(me.protection)) {
					settle(scope, "protected");
					// Not saved means asked again next time; this run already knows.
					await store.setItemAsync(itemOf(scope), "ON").catch(() => undefined);
					return "protected";
				}
				let before: string | null;
				try {
					before = await kept(scope);
				} catch {
					// ON may be written there: an OFF that cannot be checked is no answer.
					return settle(scope, "unknown");
				}
				if (before !== null && isProtected(before))
					return settle(scope, "protected");
				if (before === null)
					await store.setItemAsync(itemOf(scope), "OFF").catch(() => undefined);
				return settle(scope, "unprotected");
			}),

		/** The one way ON is cleared: for the flow in which this phone itself turned protection off. */
		turnedOff: (scope: string): Promise<void> =>
			inTurn(async () => {
				await store.setItemAsync(itemOf(scope), "OFF");
				settle(scope, "unprotected");
			}),

		subscribe(tell: () => void): () => void {
			listeners.add(tell);
			return () => {
				listeners.delete(tell);
			};
		},
	};
}

export type ProtectionState = ReturnType<typeof createProtectionState>;

export const protectionState = createProtectionState(secureStore);

/**
 * Asks the server, and falls back to the last answer kept when none comes. A
 * session the server refuses is not a missing answer: nothing is known then, and
 * nothing is learned from the profile of another account (someone signed in as
 * another person while this was asked).
 */
export async function askProtection(
	scope: string,
	readMe: () => Promise<Profile>,
	state: ProtectionState = protectionState,
): Promise<Protection> {
	let me: Profile;
	try {
		me = await readMe();
	} catch (error) {
		return isSessionEnded(error) ? "unknown" : state.load(scope);
	}
	return scopeIsOf(scope, me.id) ? state.learn(scope, me) : "unknown";
}

/**
 * What the server answers now, for a screen that is about to say whether
 * protection is on. Unlike `askProtection` it never falls back to the answer
 * the phone kept: `unknown` when none came, when it is not a plain ON or OFF,
 * or when it differs from what the phone knows (an OFF after ON). Never throws.
 */
export async function readBackProtection(
	scope: string,
	readMe: () => Promise<Profile>,
	state: ProtectionState = protectionState,
): Promise<Protection> {
	try {
		const me = await readMe();
		if (!scopeIsOf(scope, me.id)) return "unknown";
		const known = await state.learn(scope, me);
		if (me.protection !== "ON" && me.protection !== "OFF") return "unknown";
		return known === readingOf(me.protection) ? known : "unknown";
	} catch {
		return "unknown";
	}
}
