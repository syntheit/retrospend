// Whether an account has Advanced protection on, as this phone knows it. The
// one owner on the phone: the unlock screen, the background poster and the API
// client ask here and nowhere else.
//
// The answer comes from GET /me (`protection`, sent to the app's own sessions).
// ON is sticky: once the phone has seen it, no later answer takes it back, and
// the client factory (createAccountApi, auth/account-api.ts) keeps every
// personal call on the phone. OFF only says what was true when it was heard:
// another phone may have turned protection on since, so the factory sends
// nothing personal on the strength of an OFF from an earlier run (`heard`). It
// is kept in its own keystore item per account, which sign-out, an ended
// session, an account switch and the key sweep all leave alone, because the
// outbox outlives a session too. Only `turnedOff` clears it.
import { isProtected } from "@retrospend/api-contract/protection-state";
import { gotNoAnswer } from "@retrospend/device-account/turn";
import { isSessionEnded } from "@/auth/errors";
import { isAbout } from "@/data/scope";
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

/** Names an account in the keystore without its id. */
export const accountTag = (scope: string): string =>
	sha256Hex(scope).slice(0, 32);
const itemOfTag = (tag: string) => `retrospend_protection_${tag}`;
const itemOf = (scope: string) => itemOfTag(accountTag(scope));

/** Written once any account was seen protected on this phone, and never taken back. */
const EVER_ON = "retrospend_protection_ever";

const readingOf = (value: unknown): Protection =>
	isProtected(value) ? "protected" : "unprotected";

/**
 * `scope` is the account as `accountScope` (data/scope.ts) writes it.
 * `onProtected` runs each time a run of the app finds the account protected.
 */
export function createProtectionState(
	store: Store,
	onProtected: (scope: string) => void = () => undefined,
) {
	const known = new Map<string, Protection>();
	/** When the server last answered this run of the app as this account. */
	const heardAt = new Map<string, number>();
	/** Protected accounts the server last said are not. */
	const saidOff = new Set<string>();
	const listeners = new Set<() => void>();
	/** Told apart: a server that comes and goes changes nothing of the protection. */
	const hearing = new Set<() => void>();
	const inTurn = serial();

	function settle(scope: string, value: Protection): Protection {
		if (known.get(scope) !== value) {
			known.set(scope, value);
			if (value === "protected") onProtected(scope);
			for (const tell of [...listeners]) tell();
		}
		return value;
	}

	/** Notes whether the server answers this account now. */
	function hears(scope: string, answers: boolean): void {
		const did = heardAt.has(scope);
		if (answers) heardAt.set(scope, Date.now());
		else heardAt.delete(scope);
		if (did !== answers) for (const tell of [...hearing]) tell();
	}

	/** Notes what the server said of an account this phone holds as protected. */
	function said(scope: string, off: boolean): void {
		if (saidOff.has(scope) === off) return;
		if (off) saidOff.add(scope);
		else saidOff.delete(scope);
		for (const tell of [...listeners]) tell();
	}

	/** What was kept, with the item's text; a keystore that cannot be read throws. */
	async function kept(scope: string): Promise<string | null> {
		return known.get(scope) === "protected"
			? "ON"
			: store.getItemAsync(itemOf(scope));
	}

	/** Not saved means asked again next time; this run already knows. */
	async function keepOn(scope: string): Promise<void> {
		settle(scope, "protected");
		await store.setItemAsync(itemOf(scope), "ON").catch(() => undefined);
		await store.setItemAsync(EVER_ON, "ON").catch(() => undefined);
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

		/** The same for an account of which only the tag is known (auth/device-records.ts). Rejects when the keystore cannot say. */
		loadTagged: (tag: string): Promise<Protection> =>
			inTurn(async () => {
				for (const [scope, value] of known)
					if (value === "protected" && accountTag(scope) === tag) return value;
				const value = await store.getItemAsync(itemOfTag(tag));
				return value ? readingOf(value) : "unknown";
			}),

		/** Takes a fresh GET /me answer in. */
		learn: (scope: string, me: Answer): Promise<Protection> =>
			inTurn(async () => {
				hears(scope, true);
				if (me.protection !== undefined && isProtected(me.protection)) {
					await keepOn(scope);
					said(scope, false);
					return "protected";
				}
				let before: string | null;
				try {
					before = await kept(scope);
				} catch {
					// ON may be written there: an OFF that cannot be checked is no answer.
					return settle(scope, "unknown");
				}
				if (before !== null && isProtected(before)) {
					settle(scope, "protected");
					if (me.protection !== undefined) said(scope, true);
					return "protected";
				}
				if (before === null)
					await store.setItemAsync(itemOf(scope), "OFF").catch(() => undefined);
				return settle(scope, "unprotected");
			}),

		/**
		 * Whether the server says OFF of an account that is protected here. It
		 * decides nothing: the person confirms it on this phone, or nothing
		 * changes (lifecycle.ts `sendOn`).
		 */
		saidOff: (scope: string): boolean => saidOff.has(scope),

		/**
		 * A sign-in was given this account in the place of one that is protected
		 * here (auth/device-records.ts): it counts as protected as well, until the
		 * person ends that on this phone. Rejects when that cannot be kept.
		 */
		holdAsProtected: (scope: string): Promise<void> =>
			inTurn(async () => {
				const before = await kept(scope);
				if (before && isProtected(before)) return;
				await store.setItemAsync(itemOf(scope), "ON");
				settle(scope, "protected");
				said(scope, true);
			}),

		/** The one way ON is cleared: this phone itself turned protection off, or the person confirmed here that another one did. */
		turnedOff: (scope: string): Promise<void> =>
			inTurn(async () => {
				await store.setItemAsync(itemOf(scope), "OFF");
				settle(scope, "unprotected");
				said(scope, false);
			}),

		/**
		 * Whether any account was ever protected on this phone, also one that left
		 * it or turned protection off since. Rejects when the keystore cannot say.
		 */
		everOn: async (): Promise<boolean> =>
			Boolean(await store.getItemAsync(EVER_ON)),

		/**
		 * The server answered a call of this account's session. Turning protection
		 * on ends every other session, so what `learn` last heard still holds.
		 */
		heard(scope: string): void {
			if (heardAt.has(scope)) heardAt.set(scope, Date.now());
		},
		/** A call got no answer: what was heard before it says nothing about now. */
		unheard: (scope: string): void => hears(scope, false),
		/** Whether the server said in this run who this is, and no call went without an answer since. */
		isHeard: (scope: string): boolean => heardAt.has(scope),
		/** Tells when `isHeard` changes. */
		subscribeHeard(tell: () => void): () => void {
			hearing.add(tell);
			return () => {
				hearing.delete(tell);
			};
		},
		/** Whether the server answered in this run, at most `ms` ago. */
		heardWithin(scope: string, ms: number): boolean {
			const at = heardAt.get(scope);
			return at !== undefined && Date.now() - at <= ms;
		},

		subscribe(tell: () => void): () => void {
			listeners.add(tell);
			return () => {
				listeners.delete(tell);
			};
		},
	};
}

export type ProtectionState = ReturnType<typeof createProtectionState>;

export const protectionState = createProtectionState(secureStore, (scope) => {
	// Read only here: an account without protection never loads it.
	const { clearPlainCopies } =
		require("./plain-copies") as typeof import("./plain-copies");
	void clearPlainCopies(scope);
});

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
	return isAbout(me, scope) ? state.learn(scope, me) : "unknown";
}

/**
 * What the server answers now, for a screen that is about to say whether
 * protection is on. Unlike `askProtection` it never falls back to the answer
 * the phone kept: null when none came, and `unknown` when it is a refusal, not
 * a plain ON or OFF, about someone else, or not what the phone knows (an OFF
 * after ON). Never throws.
 */
export async function readBackProtection(
	scope: string,
	readMe: () => Promise<Profile>,
	state: ProtectionState = protectionState,
): Promise<Protection | null> {
	try {
		const me = await readMe();
		if (!isAbout(me, scope)) return "unknown";
		const known = await state.learn(scope, me);
		if (me.protection !== "ON" && me.protection !== "OFF") return "unknown";
		return known === readingOf(me.protection) ? known : "unknown";
	} catch (error) {
		return gotNoAnswer(error) ? null : "unknown";
	}
}
