// Who is signed in. The bearer token is in the keystore (token-store.ts, one
// per server); the profile is cached so the app opens offline. A 401 from API
// v1 means the session ended (60 days, signed out elsewhere, account turned
// off): the token and everything cached for the account are dropped and the
// sign-in screen says so. Unsynced changes (the outbox) are kept.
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
import { createSqliteStore, screenChoices } from "@/data/sqlite-store";
import { StoreNotReady } from "@/data/store";
import { getErrorLog } from "@/features/feedback/runtime";
import { invalidateReads } from "@/features/read/readLedger";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { appBuild } from "@/lib/appVersion";
import { keySlot } from "@/protection/key-holder";
import { protectionState } from "@/protection/state";
import { useKeyUpkeep } from "@/protection/useKeyUpkeep";
import { createPushControl, forgetServerPush } from "@/push/control";
import { createAccountApi } from "./account-api";
import { type AuthApi, createAuthApi, type SignInStep } from "./auth-api";
import { clearAll } from "./clearAll";
import { isSessionEnded } from "./errors";
import { clearStaleSession, startFresh } from "./first-run";
import { endSession, type FetchMe, ME_CACHE, openSession } from "./restore";
import { clearSignedOut } from "./sign-out";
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

type Local = { cache: ReadCache; outbox: Outbox };

interface SessionValue {
	state: SessionState;
	signIn(email: string, password: string): Promise<SignInStep>;
	verifyCode(code: string): Promise<SignInStep>;
	/** Changes made on this phone that the server does not have yet. */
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
	 * `discardUnsynced` drops the outbox, and a store that no longer works with
	 * it; the screen asks first. False when something could not be removed from
	 * the phone: the next start finishes it.
	 */
	signOut(options?: { discardUnsynced?: boolean }): Promise<boolean>;
	/** Null until a server is connected. */
	api: RetrospendClient | null;
	/** The connected server's address; null until one is connected. */
	baseUrl: string | null;
	/** The local store for the signed-in account. */
	local: Local | null;
}

const SessionContext = createContext<SessionValue | null>(null);
const store = createSqliteStore();
const STORE_RETRY_MS = 1000;
// The account's read cache answers only with what this build wrote (data/cache.ts).
const CACHE_BINDING = {
	build: appBuild().build,
	sticky: STICKY_CACHE_NAMES,
};

/** The local store of one account. */
function localOf(baseUrl: string, meId: string): Local {
	const scope = accountScope(baseUrl, meId);
	return {
		cache: createReadCache(store, scope, undefined, CACHE_BINDING),
		outbox: createOutbox(store, scope),
	};
}

/** Push for the account that is signed in, for the steps that end its session. */
function pushOf(
	baseUrl: string | null,
	me: Me | null,
	api: RetrospendClient | null,
) {
	return baseUrl && me
		? createPushControl({
				store,
				api,
				who: { baseUrl, meId: me.id },
				sandbox: false,
			})
		: null;
}

export function SessionProvider({ children }: { children: ReactNode }) {
	const { connection } = useServerConnection();
	const baseUrl = connection.status === "connected" ? connection.baseUrl : null;
	const [state, setState] = useState<SessionState>({ status: "loading" });
	const [storeTry, setStoreTry] = useState(0);
	const leaving = useRef(false);
	const retryStore = useCallback(() => {
		// A sign-out under way is the last word: nothing opens the session again.
		if (!leaving.current) setStoreTry((n) => n + 1);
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
	const profileCache = useMemo(
		() => (baseUrl ? createReadCache(store, baseUrl) : null),
		[baseUrl],
	);

	const meId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	// The device engine's files of anyone else go at the start, sign-in, sign-out
	// and session expiry, whether or not this build runs the engine.
	useEngineSweep(baseUrl, state.status, meId);
	const local = useMemo<Local | null>(
		() => (baseUrl && meId ? localOf(baseUrl, meId) : null),
		[baseUrl, meId],
	);

	// What the 401 handler needs, as of the latest render.
	const me = state.status === "signedIn" ? state.me : null;
	const latest = useRef({ tokens, authApi, profileCache, local, baseUrl, me });
	latest.current = { tokens, authApi, profileCache, local, baseUrl, me };

	/**
	 * The session ended on the server: forget it here, keep the outbox. `me`
	 * is null when it ended before the app opened; the push state of this
	 * server goes all the same.
	 */
	const forgetEnded = useCallback(async (meId: string | null) => {
		const { authApi, local, baseUrl } = latest.current;
		sweepExports();
		if (!baseUrl) return;
		await clearAll([
			// The server already dropped this session's devices; stop polling here.
			forgetServerPush(store, baseUrl, meId),
			local
				? local.cache.clear()
				: meId
					? createReadCache(store, accountScope(baseUrl, meId)).clear()
					: undefined,
			authApi?.clearLocal(),
			screenChoices.clear(),
		]);
	}, []);

	const expire = useCallback(async () => {
		const { tokens, profileCache, me } = latest.current;
		setState({ status: "signedOut", expired: true });
		if (!tokens || !profileCache) return;
		// A 401 during the restore arrives here with no profile loaded yet.
		await endSession({
			tokens,
			profileCache,
			ended: forgetEnded,
			meId: me?.id ?? null,
		});
	}, [forgetEnded]);

	const api = useMemo(
		() =>
			baseUrl && tokens
				? createAccountApi({
						baseUrl,
						meId: () => latest.current.me?.id ?? null,
						protection: async () => {
							const id = latest.current.me?.id;
							return id
								? protectionState.load(accountScope(baseUrl, id))
								: "unknown";
						},
						fetch: async (input, init) => {
							const response = await fetch(input, init);
							if (response.status === 401) expire();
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
		[baseUrl, tokens, expire],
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

	// Ends the opening that is under way: nothing of it is shown or written any more.
	const stopOpening = useRef(() => {});
	useEffect(() => {
		// A new try, after the store was not ready, starts this over.
		void storeTry;
		// The saved server is still being read: stay loading, so sign-in
		// never shows for a moment on the way to Home.
		if (connection.status === "loading") return;
		if (!baseUrl || !tokens || !profileCache) {
			setState({ status: "signedOut", expired: false });
			return;
		}
		let cancelled = false;
		let retry: ReturnType<typeof setTimeout> | undefined;
		stopOpening.current = () => {
			cancelled = true;
			clearTimeout(retry);
		};
		clearStaleSession(store, async () => {
			await tokens.clear();
			// Whatever state they are in.
			await keySlot.wipe(null);
		})
			.then(() =>
				openSession({
					tokens,
					fetchMe: async () => {
						const answer = await fetchMe();
						return cancelled ? { ok: false, reason: "offline" } : answer;
					},
					profileCache,
					ended: forgetEnded,
				}),
			)
			.then(({ first, settled }) => {
				if (cancelled) return;
				setState(first);
				// The server's answer, unless the person has moved on since:
				// signed out, or into another account.
				settled.then((answer) => {
					if (cancelled || !answer) return;
					setState((prev) => {
						if (prev.status !== "signedIn") return prev;
						if (answer.status === "signedOut") return answer;
						const same = !prev.me || !answer.me || prev.me.id === answer.me.id;
						return same ? answer : prev;
					});
				});
			})
			.catch((error) => {
				if (cancelled) return;
				if (error instanceof StoreNotReady) {
					setState({ status: "notReady" });
					retry = setTimeout(retryStore, STORE_RETRY_MS);
					return;
				}
				// An unreadable keystore means signing in again.
				setState({ status: "signedOut", expired: false });
			});
		return stopOpening.current;
	}, [
		connection.status,
		baseUrl,
		tokens,
		fetchMe,
		profileCache,
		forgetEnded,
		storeTry,
		retryStore,
	]);

	const finishSignIn = useCallback(
		async (step: SignInStep) => {
			if (step.status !== "signedIn") return step;
			const unlock = authApi?.takeUnlock() ?? null;
			try {
				const me = await fetchMe();
				if (!me.ok) {
					await tokens?.clear().catch(() => undefined);
					return { status: "error", reason: "network" } as const;
				}
				await startFresh(store);
				await profileCache?.write(ME_CACHE.name, ME_CACHE.schema, me.me);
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
		[fetchMe, profileCache, tokens, authApi, api, baseUrl],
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
			signIn: async (email, password) =>
				finishSignIn(
					authApi
						? await authApi.signIn(email, password)
						: { status: "error", reason: "unknown" },
				),
			verifyCode: async (code) =>
				finishSignIn(
					authApi
						? await authApi.verifyCode(code)
						: { status: "error", reason: "unknown" },
				),
			async refreshMe() {
				const fresh = await fetchMe();
				if (!fresh.ok) return;
				await profileCache?.write(ME_CACHE.name, ME_CACHE.schema, fresh.me);
				setState((prev) =>
					prev.status === "signedIn"
						? { ...prev, me: fresh.me, offline: false, offlineSince: null }
						: prev,
				);
			},
			retryStore,
			unsyncedCount: async () => {
				// Whose outbox it is cannot be read either: not the same as nothing waiting.
				if (state.status === "notReady")
					throw new StoreNotReady("The store is not open yet");
				return (await local?.outbox.all())?.length ?? 0;
			},
			async signOut(options) {
				leaving.current = true;
				stopOpening.current();
				// As of now: the store may have opened since the screen asked.
				const { baseUrl, me, local, tokens, profileCache, authApi } =
					latest.current;
				// First: removing the device needs the session this ends.
				await pushOf(baseUrl, me, api)
					?.disable()
					.catch(() => undefined);
				await authApi?.signOut();
				// No exported file outlives the session.
				sweepExports();
				// What the app recorded belongs to the person who was using it. First,
				// so what fails below is still there to report.
				await clearAll([getErrorLog().clear()]);
				const left = () => {
					leaving.current = false;
					setState({ status: "signedOut", expired: false });
				};
				if (!baseUrl || !tokens || !profileCache || !authApi) {
					left();
					return true;
				}
				return clearSignedOut(
					{
						store,
						baseUrl,
						meId: me?.id ?? null,
						// The one in use, so a write under way does not land after the clear.
						localOf: (id) =>
							local && id === me?.id ? local : localOf(baseUrl, id),
						tokens,
						profileCache,
						authApi,
						left,
					},
					options?.discardUnsynced === true,
				);
			},
		}),
		[
			state,
			api,
			local,
			authApi,
			finishSignIn,
			profileCache,
			fetchMe,
			baseUrl,
			retryStore,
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
