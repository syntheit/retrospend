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
import * as Crypto from "expo-crypto";
import { newClientId } from "@/data/ids";
import { accountScope } from "@/data/scope";
import { localStore } from "@/protection/local-store";
import { type Protection, protectionState } from "@/protection/state";
import { withTimeout } from "./sign-in-secret";
import { createTokenStore } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** What the phone last heard about that account's protection. */
	protection: () => Promise<Protection>;
	/**
	 * The person confirmed that protection was turned off elsewhere: what only
	 * this phone has goes out, though the account is still protected here.
	 */
	confirmedOff?: true;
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

const stamps: DeviceServer.Stamps = {
	key: newClientId,
	seed: async () => toBase64Url(await Crypto.getRandomBytesAsync(32)),
	now: () => new Date(),
};

export function createAccountApi(input: AccountApiInput): RetrospendClient {
	const tokens = createTokenStore(input.baseUrl);
	const remote = createRetrospendClient({
		baseUrl: input.baseUrl,
		// Hermes has no crypto.randomUUID, and the server refuses a
		// write without a key (a sort or a setting saved from the phone).
		newIdempotencyKey: newClientId,
		authHeaders: async (): Promise<Record<string, string>> => {
			const token = await tokens.get();
			return token ? { authorization: `Bearer ${token}` } : {};
		},
		fetch: async (request, init) => {
			const response = await (input.fetch ?? fetch)(request, init);
			serverClock.note(input.baseUrl, response.headers.get("date"));
			return response;
		},
	});
	const scopeNow = () => {
		const id = input.meId();
		return id ? accountScope(input.baseUrl, id) : null;
	};

	/** Sends a call, and tells the state's owner what its answer says about the account. */
	const send: RouteCall = async (path, value, options) => {
		const scope = scopeNow();
		try {
			const answer = await callOn(remote)(path, value, options);
			if (scope && !isPublicRoute(path)) protectionState.heard(scope);
			return answer;
		} catch (error) {
			const { status, code } = (error ?? {}) as ErrorFields;
			if (scope && status === undefined) protectionState.unheard(scope);
			// It came on elsewhere: from here on this phone sends nothing personal.
			if (scope && code === PROTECTED)
				await protectionState.learn(scope, { protection: "ON" });
			throw error;
		}
	};

	/** GET /me, one at a time however many calls wait for it. */
	let asking: Promise<{ me: Me; protection: Protection }> | null = null;
	const ask = () => {
		asking ??= withTimeout((options) => remote.platform.me(undefined, options))
			.then(async (me) => ({
				me,
				protection: await protectionState.learn(
					accountScope(input.baseUrl, me.id),
					me,
				),
			}))
			.finally(() => {
				asking = null;
			});
		return asking;
	};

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
		return (await ask()).protection;
	}

	return clientOver(async (path, value, options) => {
		if (path.join(".") === "platform.me")
			return (await orAborted(options.signal, ask())).me;
		if (input.confirmedOff) return send(path, value, options);
		const protection = await orAborted(options.signal, protectionFor(path));
		if (protection === "unprotected") return send(path, value, options);
		const scope = scopeNow();
		const { protectedClient } = router();
		const client = protectedClient(
			clientOver(send),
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
