// The phone's API v1 client for a signed-in account, made in one place for the
// app and for both background tasks (the push poll and the recurring poster).
// Every request of a signed-in phone leaves through a client from here, so the
// local router can answer a protected account's personal routes here, once, and
// no personal call leaves before this run's GET /me has said what the account is.
// The clients made before there is an account (prelogin-lookup.ts,
// public-api.ts) are the only others; test/transport-owner.test.ts holds the
// list.
import {
	callOn,
	clientOver,
	createRetrospendClient,
	isPublicRoute,
	isWriteRoute,
	type RetrospendClient,
	type RouteCall,
} from "@retrospend/api-client";
import type { Me } from "@retrospend/api-contract";
import type { ProblemCode } from "@retrospend/api-contract/errors";
import { toBase64Url } from "@retrospend/crypto/base64url";
import { serverClock } from "@retrospend/device-account/server-clock";
import type * as DeviceServer from "@retrospend/device-server";
import { refuseRowsBack } from "@retrospend/device-server/turn-off";
import * as Crypto from "expo-crypto";
import { newClientId } from "@/data/ids";
import { accountScope, isAbout } from "@/data/scope";
import { phoneStore } from "@/data/sqlite-store";
import { currentReader, type Reader } from "@/features/read/reader";
import type * as KeptAnswers from "@/protection/kept-answers";
import { localStore } from "@/protection/local-store";
import { type Protection, protectionState } from "@/protection/state";
import { isServerFault } from "./errors";
import { withTimeout } from "./sign-in-secret";
import { mustBeTheirs, notedOwner, type SigningIn } from "./token-owner";
import { createTokenStore, type TokenStore } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** Set while a sign-in the server just took reads who it is. Left out: this client never signs in. */
	signingIn?: () => SigningIn | null;
	/** What the phone last heard about that account's protection. */
	protection: () => Promise<Protection>;
	/**
	 * The person confirmed that protection was turned off elsewhere: what only
	 * this phone has goes out, though the account is still protected here.
	 */
	confirmedOff?: true;
	/** The app's own, so the token is read from the keystore once. */
	tokens?: TokenStore;
	/** The app adds what a 401 and a finished write mean to it. */
	fetch?: typeof globalThis.fetch;
}

/** Groups that say who the account is and give it its keys. None has a route the phone answers (a test holds it). */
export const BEFORE_KNOWN: ReadonlySet<string> = new Set([
	"platform",
	"protection",
]);

/** Read only for an account that is protected, or cannot be told not to be. */
const router = (): typeof DeviceServer => require("@retrospend/device-server");
const keptAnswers = (): typeof KeptAnswers =>
	require("@/protection/kept-answers");

const stamps: DeviceServer.Stamps = {
	key: newClientId,
	seed: async () => toBase64Url(await Crypto.getRandomBytesAsync(32)),
	now: () => new Date(),
};

/** How long the server may take to say who a token is for, and what that account is. */
const ANSWER_MS = 10_000;

export function createAccountApi(input: AccountApiInput): RetrospendClient {
	const tokens = input.tokens ?? createTokenStore(input.baseUrl);
	const { baseUrl } = input;
	const base: typeof fetch = async (request, init) => {
		const response = await (input.fetch ?? fetch)(request, init).catch(
			(cause: Error | null) => {
				// Expo's fetch fails with a plain Error, which nobody can tell from a
				// mistake of ours; the standard's own is what reads as "no answer".
				throw new TypeError(cause?.message, { cause });
			},
		);
		serverClock.note(baseUrl, response.headers.get("date"));
		return response;
	};

	const scopeNow = () => {
		const id = input.meId();
		return id ? accountScope(baseUrl, id) : null;
	};

	/** The last token that was proved, with whose it is. */
	let proved: { token: string; meId: string } | null = null;
	/** The question to the server that is under way, and the token it was asked with. */
	let asking: { token: string; me: Promise<Me> } | null = null;

	/** GET /me for this very token, one at a time however many calls wait for it. */
	function whoIs(token: string): Promise<Me> {
		if (asking?.token === token) return asking.me;
		const client = createRetrospendClient({
			baseUrl,
			authHeaders: (): Record<string, string> =>
				token ? { authorization: `Bearer ${token}` } : {},
			fetch: base,
		});
		const me = withTimeout(
			(options) => client.platform.me(undefined, options),
			ANSWER_MS,
		).then(async (answer) => {
			await mustBeTheirs(
				{ baseUrl, token },
				answer,
				proved?.token === token ? proved.meId : null,
				input.signingIn?.() ?? null,
				input.meId(),
			);
			proved = { token, meId: answer.id };
			return answer;
		});
		const mine = { token, me };
		asking = mine;
		const over = () => {
			if (asking === mine) asking = null;
		};
		me.then(over, over);
		return me;
	}
	/** Whose the token is: what the session wrote down, or the server's own answer. */
	async function ownerOf(token: string): Promise<string> {
		if (proved?.token === token) return proved.meId;
		// Looked at by every request: the session may have learned it while a question hangs.
		const meId = await notedOwner(baseUrl, token);
		if (meId === null) return (await whoIs(token)).id;
		proved = { token, meId };
		return meId;
	}
	/**
	 * The token is kept per server and the queue per account, so a request for an
	 * account leaves only with a token that is that account's. No status on the
	 * error: whoever sent it keeps what it has and tries again.
	 */
	async function mustBeOf(meId: string, token: string): Promise<void> {
		if ((await ownerOf(token)) !== meId)
			throw new Error("The token is another account's");
	}

	const remote = createRetrospendClient({
		baseUrl: input.baseUrl,
		// Hermes has no crypto.randomUUID, and the server refuses a
		// write without a key (a sort or a setting saved from the phone).
		newIdempotencyKey: newClientId,
		authHeaders: async (): Promise<Record<string, string>> => {
			const token = await tokens.get();
			return token ? { authorization: `Bearer ${token}` } : {};
		},
		// Every request made here passes, the router's and the ones around it.
		fetch: async (request, init, { path, context }) => {
			// The client always makes a Request. Copying it would use up its body on React Native.
			const { headers, signal } = request as Request;
			const token = headers.get("authorization")?.replace("Bearer ", "");
			const meId = input.meId();
			if (meId && token)
				await orAborted(signal ?? undefined, mustBeOf(meId, token));
			// Last, with nothing left to wait for: the proof may have taken a while.
			const same = input.meId() === meId;
			refuseRowsBack(path, same ? scopeNow() : null, context.turnOff);
			return base(request, init);
		},
	});
	/** Sends a call, and tells the state's owner what its answer says about the account. */
	const send: RouteCall = async (path, value, options) => {
		const scope = scopeNow();
		try {
			const answer = await callOn(remote)(path, value, options);
			if (scope && !isPublicRoute(path)) protectionState.heard(scope);
			return answer;
		} catch (error) {
			const { status, code } = (error ?? {}) as ErrorFields;
			if (scope && (status === undefined || isServerFault(error)))
				protectionState.unheard(scope);
			// It came on elsewhere: from here on this phone sends nothing personal.
			if (scope && code === PROTECTED)
				await protectionState.learn(scope, { protection: "ON" });
			throw error;
		}
	};

	/**
	 * Who is signed in, and what that account is. An answer counts only for the
	 * token it was asked with: when that was replaced meanwhile it is none, and
	 * has no status, so nobody takes it for the end of a session.
	 */
	async function askMe(): Promise<{ me: Me; protection: Protection }> {
		const token = (await tokens.get()) ?? "";
		const me = await whoIs(token);
		if (((await tokens.get()) ?? "") !== token)
			throw new Error("Someone else signed in meanwhile");
		const scope = accountScope(baseUrl, me.id);
		return { me, protection: await protectionState.learn(scope, me) };
	}

	/**
	 * Whether the account is protected, as far as this call needs to know. An
	 * OFF from an earlier run, from before a call that got no answer or (for a
	 * write) from before a quiet minute is asked about again first: protection
	 * may have come on elsewhere meanwhile. With no answer the call fails as it
	 * would have failed itself.
	 */
	async function protectionFor(path: readonly string[]) {
		const kept = await input.protection();
		if (kept === "protected") return kept;
		// Who it is, and the keys at a sign-in: asked before anything is known.
		if (BEFORE_KNOWN.has(path[0] ?? "")) return "unprotected";
		const scope = scopeNow();
		const fresh = isWriteRoute(path) ? QUIET_MS : Number.POSITIVE_INFINITY;
		if (
			kept === "unprotected" &&
			scope &&
			protectionState.heardWithin(scope, fresh)
		)
			return kept;
		const { me, protection } = await askMe();
		// Somebody else may have signed in while this call waited.
		const now = scopeNow();
		if (now && !isAbout(me, now))
			throw new Error("The call is another account's");
		return protection;
	}

	/** `send`, which gives a protected account's screens the answer of before when the server gives none. */
	function sendOrKept(scope: string | null, reader: Reader | null): RouteCall {
		const store = scope ? phoneStore.openedAccount(scope) : null;
		if (!store || !scope) return send;
		const { keepingAnswers, keptIn } = keptAnswers();
		return keepingAnswers(send, keptIn(store.cache, scope), reader);
	}

	return clientOver(async (path, value, options) => {
		const reader = currentReader();
		if (path.join(".") === "platform.me")
			return (await orAborted(options.signal, askMe())).me;
		if (input.confirmedOff) return send(path, value, options);
		const protection = await orAborted(options.signal, protectionFor(path));
		if (protection === "unprotected") return send(path, value, options);
		const scope = scopeNow();
		const { protectedClient } = router();
		const client = protectedClient(
			clientOver(sendOrKept(scope, reader)),
			scope ? localStore.of(scope) : null,
			stamps,
		);
		return callOn(client)(path, value, options);
	});
}

type ErrorFields = { status?: number; code?: string };
const PROTECTED: ProblemCode = "protected_account";
/** A write after this long without an answer asks again who the account is. */
const QUIET_MS = 60_000;

/** `work`, or a rejection as soon as the caller gives up on it. */
function orAborted<T>(
	signal: AbortSignal | undefined,
	work: Promise<T>,
): Promise<T> {
	if (!signal) return work;
	return new Promise((resolve, reject) => {
		const stop = () => reject(new Error("The call was given up"));
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop);
		work.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", stop);
		});
	});
}
