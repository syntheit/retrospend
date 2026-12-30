// Who is signed in. The bearer token is in the keystore (token-store.ts, one
// per server), and whose it is in the phone's device file; the profile is in
// the account's own cache, so the app opens offline. A 401 from API v1 means
// the session ended (60 days, signed out elsewhere, account turned off): the
// token goes and the account's reads are emptied, and the sign-in screen says
// so. Its files, their key and the changes in them that were not sent stay for
// the next sign-in. Only leaving (leave.ts) destroys those.
import type { RetrospendClient } from "@retrospend/api-client";
import type { Me } from "@retrospend/api-contract";
import { durablePart } from "@retrospend/device-account/durable-part";
import { countUnsent as countActions } from "@retrospend/device-sync/action-log";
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
import {
	type AccountStore,
	type KeyValueStore,
	StoreNotReady,
} from "@/data/store";
import { invalidateReads } from "@/features/read/readLedger";
import { protectionRun } from "@/features/settings/protection/run";
import { useRunOwner } from "@/features/settings/protection/useRunOwner";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { appBuild } from "@/lib/appVersion";
import { keySlot } from "@/protection/key-holder";
import { protectedAccount } from "@/protection/lifecycle";
import { ProtectionLifecycleContext } from "@/protection/lifecycle-context";
import { serial } from "@/protection/serial";
import { protectionState } from "@/protection/state";
import { useAppCover } from "@/protection/useAppCover";
import { useKeyUpkeep } from "@/protection/useKeyUpkeep";
import { useProtectedStore } from "@/protection/useProtectedStore";
import { createPushControl } from "@/push/control";
import { phoneControl } from "@/push/phoneControl";
import { dismissShown } from "@/push/shown";
import { createAccountApi } from "./account-api";
import { type AuthApi, createAuthApi, type SignInStep } from "./auth-api";
import { clearAll } from "./clearAll";
import { noteAddress } from "./device-records";
import { isSessionEnded } from "./errors";
import { clearStaleSession, markRun } from "./first-run";
import { finishLeaving, leave, type SignedOut } from "./leave";
import { takeOver } from "./outside";
import {
	dropReplaced,
	endReplaced,
	noteReplaced,
	takeOff,
} from "./replaced-session";
import {
	type FetchMe,
	ME_CACHE,
	openSession,
	type ProfilePort,
} from "./restore";
import { isDerivedSecret } from "./sign-in-secret";
import { NotTheirAnswer, OwnerNotKnown, type SigningIn } from "./token-owner";
import { createTokenStore, tokenTag } from "./token-store";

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

interface SessionValue {
	state: SessionState;
	signIn(email: string, password: string): Promise<SignInStep>;
	verifyCode(code: string): Promise<SignInStep>;
	/** Nobody will type the code a sign-in asked for: what waits for it goes. */
	dropCode(): Promise<void>;
	/** Changes of this account the server does not have yet. Rejects when its store cannot say. */
	unsyncedCount(): Promise<number | null>;
	/**
	 * Reads the profile again (home currency, language) and rewrites its
	 * cache. Settings calls it after a change that the rest of the app reads
	 * from `state.me`.
	 */
	refreshMe(): Promise<void>;
	/** While the state is `notReady`: tries the store again now. */
	retryStore(): void;
	/**
	 * Takes the account off this phone. `discardUnsynced`: how many unsent changes
	 * the person agreed to lose, Infinity when nobody could count them. It answers
	 * `unsent`, and nothing has happened, when there are more by then.
	 */
	signOut(options?: { discardUnsynced?: number }): Promise<SignedOut>;
	/** A sign-out is under way. */
	signingOut: boolean;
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
	cache: createReadCache(store.cache, scope, undefined, CACHE_BINDING, () =>
		protectionState.load(scope),
	),
	outbox: createOutbox(store.durable, scope),
	store,
});
/** The profile is read by every build: without it an update opens nothing offline. */
const profileOf = (store: AccountStore, scope: string) =>
	createReadCache(store.cache, scope);

/** Leaves out no change: also one there was nothing to send of, as the server may lack it after all, and signing out deletes the only copy. */
const everyOne = () => new Set<string>();
/** What of the account the server does not have, in its durable store: what waits in the outbox, and a protected account's own changes and what a restore set aside. */
const countUnsent = async (
	durable: KeyValueStore,
	scope: string,
): Promise<number> =>
	(await createOutbox(durable, scope).all()).length +
	(await countActions(durablePart(durable, scope), everyOne));

export function SessionProvider({ children }: { children: ReactNode }) {
	const { connection } = useServerConnection();
	const baseUrl = connection.status === "connected" ? connection.baseUrl : null;
	const [state, setState] = useState<SessionState>({ status: "loading" });
	const [storeTry, setStoreTry] = useState(0);
	// Raised whenever a session begins or ends: what an earlier one still waits
	// for (a profile, a 401) is not about the one there is now.
	const epoch = useRef(0);
	// Set while a sign-in the server just took reads who it is (token-owner.ts).
	const signingIn = useRef<SigningIn | null>(null);
	/** The sign-in under way, through its code: its address, and who was signed in as it began, who only proves who they are. */
	const attempt = useRef<SigningIn & { email: string }>({
		email: "",
		meId: null,
	});
	const [signingOut, setSigningOut] = useState(false);
	// The steps that make an account's store, or end a session, one after another:
	// an opening that starts during a sign-out waits for it, and finds no token.
	const [inTurn] = useState(serial);
	const retryStore = useCallback(() => setStoreTry((n) => n + 1), []);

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

	/** Takes the profile the server gave for this token: whoever it is, is signed in. `accepted`: by a sign-in just now. False when that session is over. */
	const remember = useCallback(
		({ me, token }: { me: Me; token: string }, at: number, accepted = false) =>
			inTurn(async () => {
				const { baseUrl, tokens } = latest.current;
				if (!baseUrl || epoch.current !== at) return false;
				const scope = accountScope(baseUrl, me.id);
				const who = { baseUrl, meId: me.id, token: tokenTag(token) };
				const before = await phoneStore.signedInAs().catch(() => null);
				let store: AccountStore;
				try {
					let taken = accepted;
					store = await phoneStore
						.createAccount(scope, taken)
						.catch(async (error) => {
							// The app died between the sign-in and the files being set aside.
							taken =
								error instanceof StoreNotReady &&
								!accepted &&
								(await tokens?.isNew(token)) === true;
							if (!taken) throw error;
							return phoneStore.createAccount(scope, true);
						});
					// One that stays only says again what the server said.
					if (taken) await tokens?.settle().catch(() => undefined);
				} catch (error) {
					// It is here and does not open: it is still this person's to leave.
					if (error instanceof StoreNotReady) await phoneStore.setSignedIn(who);
					throw error;
				}
				// Last: a start that finds the account without its key ends the session.
				await phoneStore.setSignedIn(who);
				await clearAll([
					takeOver(scope, before && accountScope(before.baseUrl, before.meId)),
					protectionState.peek(scope) === "protected" &&
						me.email &&
						noteAddress({ baseUrl, userId: me.id, email: me.email }, "server"),
				]);
				await screenChoices.show(store);
				await profileOf(store, scope).write(ME_CACHE.name, ME_CACHE.schema, me);
				return true;
			}),
		[inTurn],
	);

	/** The server ended the session: the token and the reads go, the account's files and what is unsent stay. */
	const end = useCallback(
		(expired: boolean) => {
			const known = latest.current.meId;
			epoch.current += 1;
			setState({ status: "signedOut", expired });
			sweepExports();
			void clearAll([dismissShown()]);
			const { baseUrl: server, authApi: auth } = latest.current;
			if (server && auth)
				void dropReplaced(server, auth).catch(() => undefined);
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
							isCurrent: async () => false,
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
						tokens,
						meId: () => latest.current.meId,
						signingIn: () => signingIn.current,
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
		const token = await tokens?.get();
		if (!api || !baseUrl || !token) return { ok: false, reason: "offline" };
		try {
			const me = await api.platform.me();
			// The client answers for the token of now: is that still this one?
			if ((await tokens?.get()) !== token)
				return { ok: false, reason: "offline" };
			return { ok: true, me, token };
		} catch (error) {
			if (error instanceof NotTheirAnswer)
				return { ok: false, reason: "notTheirs" };
			return {
				ok: false,
				// Whose the session is only a new sign-in tells: files and changes stay.
				reason:
					isSessionEnded(error) || error instanceof OwnerNotKnown
						? "unauthorized"
						: "offline",
			};
		}
	}, [api, baseUrl, tokens]);
	useKeyUpkeep(baseUrl, state.status, meId, api);
	useRunOwner(baseUrl, state.status, meId);
	useProtectedStore(baseUrl, meId, api, local);
	useAppCover(baseUrl, meId);

	/** Sessions that a sign-in replaced end on the server, all of them when nobody is signed in. Nothing waits for it. */
	const endOthers = useCallback(async () => {
		if (!authApi || !baseUrl || !tokens) return;
		const inUse = await tokens.get();
		if (!inUse) return dropReplaced(baseUrl, authApi);
		await endReplaced(baseUrl, authApi, inUse, async () => {
			const { local, meId } = latest.current;
			const store = local?.store.durable;
			if (store && meId)
				await phoneControl({ store, api, who: { baseUrl, meId } }).refresh();
		});
	}, [api, authApi, baseUrl, tokens]);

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
			async read(token) {
				const who = await phoneStore.signedInAs();
				if (who?.baseUrl !== baseUrl) return null;
				// A newer token than the one that was proved: whose it is, the server says.
				if (who.token && who.token !== tokenTag(token)) return null;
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
			async write(answer) {
				await remember(answer, at);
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
			void endOthers().catch(() => undefined);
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
		endOthers,
		inTurn,
		storeTry,
		retryStore,
	]);

	/** Whose the address of the sign-in is now, before the app goes on as that account. */
	const isNoted = useCallback(
		async (userId: string): Promise<boolean> => {
			const { email, meId } = attempt.current;
			if (!baseUrl) return false;
			return noteAddress(
				{ baseUrl, userId, email },
				// The address of a proof comes from GET /me (session-secret.ts).
				meId ? "server" : "person",
			).then(
				() => true,
				() => false,
			);
		},
		[baseUrl],
	);

	/** What follows the server's yes. Until that, whoever is signed in stays as they are. */
	const finishSignIn = useCallback(
		async (step: SignInStep, had: string | null): Promise<SignInStep> => {
			if (step.status !== "signedIn") return step;
			const unlock = authApi?.takeUnlock() ?? null;
			try {
				const { meId } = latest.current;
				epoch.current += 1;
				const at = epoch.current;
				signingIn.current = { meId: attempt.current.meId };
				const answer = await fetchMe().finally(() => {
					signingIn.current = null;
				});
				if (!answer.ok) {
					if (!meId) await tokens?.clear().catch(() => undefined);
					// Somebody else's session: the person keeps theirs, and that one ends.
					else if (answer.reason === "notTheirs" && baseUrl && had) {
						const other = await tokens?.get();
						if (other) await noteReplaced(baseUrl, other);
						await tokens?.set(had);
						await tokens?.settle();
					}
					return { status: "error", reason: "network" };
				}
				if (!(await isNoted(answer.me.id))) {
					if (!meId) await tokens?.clear().catch(() => undefined);
					return { status: "error", reason: "unknown" };
				}
				await markRun(deviceStore);
				if (!(await remember(answer, at, true))) return step;
				// Before the app opens, so a protected account never sees the unlock
				// screen right after typing its password.
				if (unlock && api && baseUrl)
					await keySlot.openAtSignIn(
						{ baseUrl, userId: answer.me.id },
						unlock,
						api.protection,
					);
				setState({
					status: "signedIn",
					me: answer.me,
					offline: false,
					offlineSince: null,
				});
				return step;
			} catch (error) {
				// This account's files are here and do not open: the screen for that asks.
				if (error instanceof StoreNotReady) {
					retryStore();
					return step;
				}
				await clearAll([Promise.reject(error)]);
				return { status: "error", reason: "unknown" };
			} finally {
				unlock?.wipe();
			}
		},
		[fetchMe, isNoted, remember, retryStore, tokens, authApi, api, baseUrl],
	);

	/** A step of a sign-in, which may replace the session there is. */
	const replacing = useCallback(
		async (ask: () => Promise<SignInStep>): Promise<SignInStep> => {
			const had = latest.current.meId ? await tokens?.get() : null;
			if (baseUrl && had)
				await noteReplaced(baseUrl, had).catch(() => undefined);
			const step = await finishSignIn(await ask(), had ?? null);
			// Refused, or stopped at a code: it is in use, and nobody may end it.
			if (baseUrl && had && (await tokens?.get()) === had)
				await takeOff(baseUrl, had).catch(() => undefined);
			void endOthers().catch(() => undefined);
			return step;
		},
		[baseUrl, tokens, finishSignIn, endOthers],
	);

	const unsyncedCount = useCallback(async (): Promise<number | null> => {
		const { baseUrl } = latest.current;
		const meId = await whose();
		// Whose it is is not known either: then nothing is destroyed, or lost.
		if (!baseUrl || !meId) return 0;
		const scope = accountScope(baseUrl, meId);
		const store = await accountStore(scope);
		// What was set aside is deleted with the account, and nobody can count it.
		if (phoneStore.hasAside(scope)) return null;
		return store ? countUnsent(store.durable, scope) : 0;
	}, [whose]);

	/** `who`: the account the person was asked about, when the profile said. */
	const signOut = useCallback(
		(who: string | null, agreed: number): Promise<SignedOut> => {
			// Before anything waits: turning protection on or off stops here.
			protectionRun.drop();
			setSigningOut(true);
			return inTurn(async (): Promise<SignedOut> => {
				const { baseUrl, tokens, authApi, local } = latest.current;
				const left = () => setState({ status: "signedOut", expired: false });
				if (!baseUrl || !tokens || !authApi) {
					left();
					return "done";
				}
				let meId = who;
				try {
					meId ??= await whose();
				} catch {
					if (agreed === 0) return "unsent";
				}
				// What was being saved when the person pressed is saved, and counted.
				await local?.outbox.all().catch(() => undefined);
				const scope = accountScope(baseUrl, meId ?? "");
				const may = async (durable: KeyValueStore) =>
					(await countUnsent(durable, scope)) <= agreed;
				// Nothing of it writes to the store any more when that ends.
				const goOn = await protectedAccount.letGo();
				const end = await leave(
					{ baseUrl, meId, tokens, authApi },
					agreed === Number.POSITIVE_INFINITY ? undefined : may,
					async () => {
						epoch.current += 1;
						void screenChoices.show(null);
						left();
					},
				);
				if (end === "unsent") goOn();
				return end;
			}).finally(() => {
				setSigningOut(false);
			});
		},
		[inTurn, whose],
	);

	// An export or a picked picture left behind when the app last stopped is removed at launch.
	useEffect(() => {
		sweepExports();
	}, []);

	const value = useMemo<SessionValue>(
		() => ({
			state,
			api,
			baseUrl,
			local,
			signingOut,
			signIn: async (email, password) => {
				if (!authApi) return { status: "error", reason: "unknown" };
				// After a sign-out under way, whose last steps would take the new token.
				await inTurn(() => clearAll([finishLeaving()]));
				const { meId } = latest.current;
				// A proof whose session ended before it: the person signs in themself.
				if (!meId && isDerivedSecret(password))
					return { status: "error", reason: "network" };
				attempt.current = { email, meId };
				return replacing(() => authApi.signIn(email, password));
			},
			verifyCode: async (code) =>
				authApi
					? replacing(() => authApi.verifyCode(code))
					: { status: "error", reason: "unknown" },
			dropCode: async () => authApi?.clearLocal(),
			async refreshMe() {
				const at = epoch.current;
				const fresh = await fetchMe();
				if (!fresh.ok || !(await remember(fresh, at))) return;
				setState((prev) =>
					prev.status === "signedIn"
						? { ...prev, me: fresh.me, offline: false, offlineSince: null }
						: prev,
				);
			},
			retryStore,
			unsyncedCount,
			signOut: (options) => signOut(meId, options?.discardUnsynced ?? 0),
			endSession: () => end(false),
			async deleteAccount(remove) {
				// Before it is asked: the 401 of another call may end the session meanwhile.
				const { meId } = latest.current;
				if (!meId) throw new Error("Nobody is signed in");
				await remove();
				return signOut(meId, Number.POSITIVE_INFINITY);
			},
		}),
		[
			state,
			api,
			meId,
			local,
			authApi,
			tokens,
			replacing,
			fetchMe,
			remember,
			unsyncedCount,
			signingOut,
			baseUrl,
			retryStore,
			signOut,
			end,
			inTurn,
		],
	);

	return (
		<SessionContext.Provider value={value}>
			<ProtectionLifecycleContext.Provider value={protectedAccount.lifecycle}>
				{children}
			</ProtectionLifecycleContext.Provider>
		</SessionContext.Provider>
	);
}

export function useSession(): SessionValue {
	const value = useContext(SessionContext);
	if (!value) throw new Error("useSession needs a SessionProvider above it");
	return value;
}
