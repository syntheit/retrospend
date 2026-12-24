// Who is signed in. The bearer token is in the keystore (token-store.ts, one
// per server), and whose it is in the phone's device file; the profile is in
// the account's own cache, so the app opens offline. A 401 from API v1 means
// the session ended (60 days, signed out elsewhere, account turned off): the
// token goes and the account's reads are emptied, and the sign-in screen says
// so. Its files, their key and the changes in them that were not sent stay for
// the next sign-in. Only leaving (leave.ts) destroys those.
import type { RetrospendClient } from "@retrospend/api-client";
import type { Me } from "@retrospend/api-contract";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useServerConnection } from "@/auth/server-connection";
import {
	createReadCache,
	type ReadCache,
	STICKY_CACHE_NAMES,
} from "@/data/cache";
import { useEngineSweep } from "@/data/engine-db/useEngineSweep";
import { createOutbox, type Outbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import {
	accountStore,
	deviceStore,
	phoneStore,
	screenChoices,
} from "@/data/sqlite-store";
import { type AccountStore, StoreNotReady } from "@/data/store";
import { getErrorLog } from "@/features/feedback/runtime";
import { invalidateReads } from "@/features/read/readLedger";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { appBuild } from "@/lib/appVersion";
import { keySlot } from "@/protection/key-holder";
import { serial } from "@/protection/serial";
import { protectionState } from "@/protection/state";
import { useKeyUpkeep } from "@/protection/useKeyUpkeep";
import { createPushControl } from "@/push/control";
import { createAccountApi } from "./account-api";
import { type AuthApi, createAuthApi, type SignInStep } from "./auth-api";
import { clearAll } from "./clearAll";
import { isSessionEnded } from "./errors";
import { clearStaleSession, markRun } from "./first-run";
import { finishLeaving, leave } from "./leave";
import {
	type FetchMe,
	ME_CACHE,
	openSession,
	type ProfilePort,
} from "./restore";
import { createTokenStore } from "./token-store";

export type SessionState =
	| { status: "loading" }
	/** The phone's store cannot be opened yet: who is signed in is not known, and it is tried again. */
	| { status: "notReady" }
	| { status: "signedOut"; expired: boolean }
	| {
			status: "signedIn";
			me: Me | null;
			offline: boolean;
			offlineSince: string | null;
	  };

type Local = {
	cache: ReadCache;
	outbox: Outbox;
	/** Where every other row of the account goes. */
	store: AccountStore;
};

/**
 * `left`: something of the account could not be destroyed; the next start goes
 * on with it. `unsent`: nothing happened, there are changes to ask about first.
 */
export type SignedOut = "done" | "left" | "unsent";

interface SessionValue {
	state: SessionState;
	signIn(email: string, password: string): Promise<SignInStep>;
	verifyCode(code: string): Promise<SignInStep>;
	/** Changes of this account the server does not have yet. Rejects when its store cannot say. */
	unsyncedCount(): Promise<number>;
	/**
	 * Reads the profile again (home currency, language) and rewrites its
	 * cache. Settings calls it after a change that the rest of the app reads
	 * from `state.me`.
	 */
	refreshMe(): Promise<void>;
	/** While the state is `notReady`: tries the store again now. */
	retryStore(): void;
	/**
	 * Takes the account off this phone. `discardUnsynced`: the person agreed to
	 * lose its unsent changes. Without that it answers `unsent` while there are
	 * any, or nobody can say.
	 */
	signOut(options?: { discardUnsynced?: boolean }): Promise<SignedOut>;
	/** The server ended the session and the phone was told (a new password): the same as a 401, with no word about it. */
	endSession(): Promise<void>;
	/**
	 * Runs `remove`, which deletes the account on the server, and takes the
	 * account off this phone once the server has said yes. A rejection changes
	 * nothing here, whatever it means.
	 */
	deleteAccount(remove: () => Promise<void>): Promise<SignedOut>;
	/** Null until a server is connected. */
	api: RetrospendClient | null;
	/** The connected server's address; null until one is connected. */
	baseUrl: string | null;
	/** The local store for the signed-in account. */
	local: Local | null;
}

const SessionContext = createContext<SessionValue | null>(null);
const STORE_RETRY_MS = 1000;
// The account's read cache answers only with what this build wrote (data/cache.ts).
const CACHE_BINDING = {
	build: appBuild().build,
	sticky: STICKY_CACHE_NAMES,
};

const localOf = (store: AccountStore, scope: string): Local => ({
	cache: createReadCache(store.cache, scope, undefined, CACHE_BINDING),
	outbox: createOutbox(store.durable, scope),
	store,
});
/** The profile is read by every build: without it an update opens nothing offline. */
const profileOf = (store: AccountStore, scope: string) =>
	createReadCache(store.cache, scope);

/** What of the account the server does not have. A row another part keeps unsent is counted here too. */
const countUnsent = async ({ outbox }: Local): Promise<number> =>
	(await outbox.all()).length;

export function SessionProvider({ children }: { children: ReactNode }) {
	const { connection } = useServerConnection();
	const baseUrl = connection.status === "connected" ? connection.baseUrl : null;
	const [state, setState] = useState<SessionState>({ status: "loading" });
	const [storeTry, setStoreTry] = useState(0);
	// Raised whenever a session begins or ends: what an earlier one still waits
	// for (a profile, a 401) is not about the one there is now.
	const epoch = useRef(0);
	/** A sign-out under way is the last word: nothing opens or ends the session beside it. */
	const signingOut = useRef(false);
	// The steps that make an account's store, or end a session, one after another.
	const [inTurn] = useState(serial);
	const retryStore = useCallback(() => {
		if (!signingOut.current) setStoreTry((n) => n + 1);
	}, []);

	const tokens = useMemo(
		() => (baseUrl ? createTokenStore(baseUrl) : null),
		[baseUrl],
	);
	const authApi = useMemo<AuthApi | null>(
		() => (baseUrl && tokens ? createAuthApi(baseUrl, tokens) : null),
		[baseUrl, tokens],
	);
	// Changing the server on the two-factor step drops this sign-in, and what its
	// password opened with it.
	useEffect(() => () => authApi?.takeUnlock()?.wipe(), [authApi]);
	const meId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	// The device engine's files of anyone else go at the start, sign-in, sign-out
	// and session expiry, whether or not this build runs the engine.
	useEngineSweep(baseUrl, state.status, meId);
	const local = useMemo<Local | null>(() => {
		const scope = baseUrl && meId && accountScope(baseUrl, meId);
		// Opened by whatever told who is signed in.
		const store = scope ? phoneStore.openedAccount(scope) : null;
		return store && scope ? localOf(store, scope) : null;
	}, [baseUrl, meId]);

	// What the steps below need, as of the latest render.
	const latest = useRef({ tokens, authApi, local, baseUrl, meId });
	latest.current = { tokens, authApi, local, baseUrl, meId };

	/** The account of this session: the profile's, or the one the phone wrote down. */
	const whose = useCallback(async (): Promise<string | null> => {
		const { baseUrl, meId } = latest.current;
		if (meId) return meId;
		const who = await phoneStore.signedInAs();
		return who?.baseUrl === baseUrl ? who.meId : null;
	}, []);

	/** Takes the profile of whoever is signed in. False when that session is over. */
	const remember = useCallback(
		(me: Me, at: number) =>
			inTurn(async () => {
				const { baseUrl } = latest.current;
				if (!baseUrl || epoch.current !== at) return false;
				// First: a store that does not open is still this person's to leave.
				await phoneStore.setSignedIn({ baseUrl, meId: me.id });
				const scope = accountScope(baseUrl, me.id);
				const store = await phoneStore.createAccount(scope);
				await screenChoices.show(store);
				await profileOf(store, scope).write(ME_CACHE.name, ME_CACHE.schema, me);
				return true;
			}),
		[inTurn],
	);

	/** The server ended the session: the token and the reads go, the account's files and what is unsent stay. */
	const end = useCallback(
		(expired: boolean) => {
			if (signingOut.current) return Promise.resolve();
			const known = latest.current.meId;
			epoch.current += 1;
			setState({ status: "signedOut", expired });
			sweepExports();
			return inTurn(async () => {
				const { baseUrl, tokens, authApi } = latest.current;
				if (!baseUrl) return;
				const meId = known ?? (await whose().catch(() => null));
				const scope = meId && accountScope(baseUrl, meId);
				const store = scope
					? await accountStore(scope).catch(() => null)
					: null;
				await clearAll([
					// The server already dropped this session's devices; stop polling here.
					store &&
						meId &&
						createPushControl({
							store: store.durable,
							api: null,
							who: { baseUrl, meId },
							sandbox: false,
						}).disable(),
					store && scope && profileOf(store, scope).clear(),
					screenChoices.clear(),
					authApi?.clearLocal(),
					tokens?.clear(),
					phoneStore.setSignedIn(null),
				]);
			});
		},
		[inTurn, whose],
	);

	const api = useMemo(
		() =>
			baseUrl && tokens
				? createAccountApi({
						baseUrl,
						meId: () => latest.current.meId,
						protection: async () => {
							const id = latest.current.meId;
							return id
								? protectionState.load(accountScope(baseUrl, id))
								: "unknown";
						},
						fetch: async (input, init) => {
							const at = epoch.current;
							const response = await fetch(input, init);
							if (response.status === 401 && epoch.current === at)
								void end(true);
							// A write that went through makes every read stale.
							const method = (
								init?.method ??
								(typeof input === "object" && "method" in input
									? input.method
									: "GET")
							).toUpperCase();
							if (response.ok && method !== "GET" && method !== "HEAD") {
								invalidateReads();
							}
							return response;
						},
					})
				: null,
		[baseUrl, tokens, end],
	);

	const fetchMe = useCallback(async (): Promise<FetchMe> => {
		if (!api || !baseUrl) return { ok: false, reason: "offline" };
		try {
			const me = await api.platform.me();
			await protectionState.learn(accountScope(baseUrl, me.id), me);
			return { ok: true, me };
		} catch (error) {
			return {
				ok: false,
				reason: isSessionEnded(error) ? "unauthorized" : "offline",
			};
		}
	}, [api, baseUrl]);
	useKeyUpkeep(baseUrl, state.status, meId, api);

	useEffect(() => {
		// A new try, after the store was not ready, starts this over.
		void storeTry;
		// The saved server is still being read: stay loading, so sign-in
		// never shows for a moment on the way to Home.
		if (connection.status === "loading") return;
		if (!baseUrl || !tokens) {
			setState({ status: "signedOut", expired: false });
			// Whatever server it was about, an unfinished leaving is finished.
			void clearAll([inTurn(finishLeaving)]);
			return;
		}
		epoch.current += 1;
		const at = epoch.current;
		const over = () => epoch.current !== at;
		let retry: ReturnType<typeof setTimeout> | undefined;
		const profile: ProfilePort = {
			async read() {
				const who = await phoneStore.signedInAs();
				if (who?.baseUrl !== baseUrl) return null;
				const scope = accountScope(baseUrl, who.meId);
				const store = await accountStore(scope);
				if (!store || over()) return null;
				await screenChoices.show(store);
				const kept = await profileOf(store, scope).read<Me>(
					ME_CACHE.name,
					ME_CACHE.schema,
				);
				return kept && { me: kept.data, fetchedAt: kept.fetchedAt };
			},
			async write(me) {
				await remember(me, at);
			},
		};
		async function open(server: string, token: typeof tokens) {
			if (!token) return;
			const stuck = await inTurn(finishLeaving);
			await clearStaleSession(deviceStore, async () => {
				await token.clear();
				// Whatever state they are in.
				await keySlot.wipe(null);
			});
			if (over()) return;
			if (stuck.has(server))
				return setState({ status: "signedOut", expired: false });
			const { first, settled } = await openSession({
				tokens: token,
				fetchMe,
				profile,
				// The 401 itself may have ended it already.
				ended: async () => {
					if (!over()) await end(true);
				},
			});
			if (over()) return;
			setState(first);
			// The server's answer, unless the session is another one by now.
			const answer = await settled;
			if (answer && !over()) setState(answer);
		}
		open(baseUrl, tokens).catch((error) => {
			if (over()) return;
			if (error instanceof StoreNotReady) {
				setState({ status: "notReady" });
				retry = setTimeout(retryStore, STORE_RETRY_MS);
				return;
			}
			// An unreadable keystore means signing in again.
			setState({ status: "signedOut", expired: false });
		});
		return () => {
			clearTimeout(retry);
			// Nothing of this opening is shown or written any more.
			if (!over()) epoch.current += 1;
		};
	}, [
		connection.status,
		baseUrl,
		tokens,
		fetchMe,
		remember,
		end,
		inTurn,
		storeTry,
		retryStore,
	]);

	const finishSignIn = useCallback(
		async (step: SignInStep) => {
			if (step.status !== "signedIn") return step;
			const unlock = authApi?.takeUnlock() ?? null;
			try {
				epoch.current += 1;
				const at = epoch.current;
				const me = await fetchMe();
				if (!me.ok) {
					await tokens?.clear().catch(() => undefined);
					return { status: "error", reason: "network" } as const;
				}
				await markRun(deviceStore);
				try {
					if (!(await remember(me.me, at))) return step;
				} catch (error) {
					if (!(error instanceof StoreNotReady)) throw error;
					// This account's files are here and do not open: the screen for that asks.
					retryStore();
					return step;
				}
				// Before the app opens, so a protected account never sees the unlock
				// screen right after typing its password.
				if (unlock && api && baseUrl)
					await keySlot.openAtSignIn(
						{ baseUrl, userId: me.me.id },
						unlock,
						api.protection,
					);
				setState({
					status: "signedIn",
					me: me.me,
					offline: false,
					offlineSince: null,
				});
				return step;
			} finally {
				unlock?.wipe();
			}
		},
		[fetchMe, remember, retryStore, tokens, authApi, api, baseUrl],
	);

	const unsent = useCallback(
		async (local: Local | null): Promise<number> => {
			if (local) return countUnsent(local);
			const { baseUrl } = latest.current;
			const meId = await whose();
			// Whose it is is not known either: then nothing is destroyed, or lost.
			if (!baseUrl || !meId) return 0;
			const scope = accountScope(baseUrl, meId);
			const store = await accountStore(scope);
			return store ? countUnsent(localOf(store, scope)) : 0;
		},
		[whose],
	);

	/** `who`: the account the person was asked about, when the profile said. */
	const signOut = useCallback(
		(
			who: string | null,
			{ agreed, deleted = false }: { agreed: boolean; deleted?: boolean },
		): Promise<SignedOut> =>
			inTurn(async () => {
				const { baseUrl, authApi, local } = latest.current;
				const left = () => setState({ status: "signedOut", expired: false });
				if (!baseUrl || !authApi) {
					left();
					return "done";
				}
				// Asked again here: a change may have come since the screen counted.
				if (!agreed && (await unsent(local).catch(() => null)) !== 0)
					return "unsent";
				signingOut.current = true;
				epoch.current += 1;
				try {
					const meId = who ?? (await whose().catch(() => null));
					// No exported file outlives the session.
					sweepExports();
					// What the app recorded belongs to the person who was using it. Before
					// the rest, so what fails there is still there to report.
					await clearAll([getErrorLog().clear()]);
					const store = meId
						? await accountStore(accountScope(baseUrl, meId)).catch(() => null)
						: null;
					// Removing the device needs the session this ends.
					if (store && meId && !deleted)
						await createPushControl({
							store: store.durable,
							api,
							who: { baseUrl, meId },
							sandbox: false,
						})
							.disable()
							.catch(() => undefined);
					const gone = await leave({ baseUrl, meId }, authApi, () => {
						void screenChoices.show(null);
						left();
					});
					return gone ? "done" : "left";
				} finally {
					signingOut.current = false;
				}
			}),
		[api, inTurn, whose, unsent],
	);

	// An export left behind when the app last stopped is removed at launch.
	useEffect(() => {
		sweepExports();
	}, []);

	const value = useMemo<SessionValue>(
		() => ({
			state,
			api,
			baseUrl,
			local,
			signIn: async (email, password) => {
				if (!authApi) return { status: "error", reason: "unknown" };
				// After a sign-out under way, whose last steps would take the new token.
				const ready = await inTurn(async () => {
					await clearAll([finishLeaving()]);
					// Until the profile says who it is, the token is nobody's.
					return clearAll([phoneStore.setSignedIn(null)]);
				});
				if (!ready) return { status: "error", reason: "unknown" };
				return finishSignIn(await authApi.signIn(email, password));
			},
			verifyCode: async (code) =>
				finishSignIn(
					authApi
						? await authApi.verifyCode(code)
						: { status: "error", reason: "unknown" },
				),
			async refreshMe() {
				const at = epoch.current;
				const fresh = await fetchMe();
				if (!fresh.ok || !(await remember(fresh.me, at))) return;
				setState((prev) =>
					prev.status === "signedIn"
						? { ...prev, me: fresh.me, offline: false, offlineSince: null }
						: prev,
				);
			},
			retryStore,
			unsyncedCount: () => unsent(local),
			signOut: (options) =>
				signOut(meId, { agreed: options?.discardUnsynced ?? false }),
			endSession: () => end(false),
			async deleteAccount(remove) {
				// Before it is asked: the 401 of another call may end the session meanwhile.
				const { meId } = latest.current;
				if (!meId) throw new Error("Nobody is signed in");
				await remove();
				return signOut(meId, { agreed: true, deleted: true });
			},
		}),
		[
			state,
			api,
			meId,
			local,
			authApi,
			finishSignIn,
			fetchMe,
			remember,
			unsent,
			baseUrl,
			retryStore,
			signOut,
			end,
			inTurn,
		],
	);

	return (
		<SessionContext.Provider value={value}>{children}</SessionContext.Provider>
	);
}

export function useSession(): SessionValue {
	const value = useContext(SessionContext);
	if (!value) throw new Error("useSession needs a SessionProvider above it");
	return value;
}
