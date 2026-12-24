// The phone's API v1 client for a signed-in account, made in one place for the
// app and for both background tasks (the push poll and the recurring poster).
// Every request of a signed-in phone leaves through a client from here, so the
// local router can answer a protected account's personal routes here, once.
// The clients made before there is an account (prelogin-lookup.ts,
// public-api.ts) are the only others; test/transport-owner.test.ts holds the
// list.
import {
	callOn,
	clientOver,
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import { toBase64Url } from "@retrospend/crypto/base64url";
import type * as DeviceServer from "@retrospend/device-server";
import { refuseRowsBack } from "@retrospend/device-server/turn-off";
import * as Crypto from "expo-crypto";
import { newClientId } from "@/data/ids";
import { accountScope } from "@/data/scope";
import { phoneStore } from "@/data/sqlite-store";
import { localStore } from "@/protection/local-store";
import { type Protection, protectionState } from "@/protection/state";
import { withTimeout } from "./sign-in-secret";
import { createTokenStore, type TokenStore, tokenTag } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** Whether that account is protected, asked before every request. */
	protection: () => Promise<Protection>;
	/** The app's own, so the token is read from the keystore once. */
	tokens?: TokenStore;
	/** The app adds what a 401 and a finished write mean to it. */
	fetch?: typeof globalThis.fetch;
}

/** How long the server may take to say whose a token is. */
const OWNER_MS = 10_000;

/** Waits for `work` no longer than the request itself does. */
function unlessAborted(
	work: Promise<void>,
	signal: AbortSignal | null | undefined,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(new Error("The request was aborted"));
		if (signal?.aborted) stop();
		signal?.addEventListener("abort", stop);
		work
			.then(resolve, reject)
			.finally(() => signal?.removeEventListener("abort", stop));
	});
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
	const tokens = input.tokens ?? createTokenStore(input.baseUrl);
	const { baseUrl } = input;
	const base = input.fetch ?? ((request, init) => fetch(request, init));
	const scopeNow = () => {
		const id = input.meId();
		return id ? accountScope(baseUrl, id) : null;
	};

	/** The last token that was proved, with whose it is. */
	let proved: { token: string; meId: string } | null = null;
	/** The question to the server that is under way. */
	let asking: { token: string; meId: Promise<string> } | null = null;

	function ask(token: string): Promise<string> {
		if (asking?.token === token) return asking.meId;
		const client = createRetrospendClient({
			baseUrl,
			authHeaders: () => ({ authorization: `Bearer ${token}` }),
			fetch: base,
		});
		const meId = withTimeout(
			(options) => client.platform.me(undefined, options),
			OWNER_MS,
		).then((me) => {
			proved = { token, meId: me.id };
			return me.id;
		});
		const mine = { token, meId };
		asking = mine;
		const over = () => {
			if (asking === mine) asking = null;
		};
		meId.then(over, over);
		return meId;
	}
	/** Whose the token is: what the session wrote down, or the server's own answer. */
	async function ownerOf(token: string): Promise<string> {
		if (proved?.token === token) return proved.meId;
		// Looked at by every request: the session may have learned it while a question hangs.
		const who = await phoneStore.signedInAs();
		if (who?.baseUrl !== baseUrl || who.token !== tokenTag(token))
			return ask(token);
		proved = { token, meId: who.meId };
		return who.meId;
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
		baseUrl,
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
			const { url, headers, signal } = request as Request;
			const token = headers.get("authorization")?.replace("Bearer ", "");
			const meId = input.meId();
			// Who it is may always be asked: that is how a session finds out.
			if (meId && token && !new URL(url).pathname.endsWith("/api/v1/me"))
				await unlessAborted(mustBeOf(meId, token), signal);
			// Last, with nothing left to wait for: the proof may have taken a while.
			const same = input.meId() === meId;
			refuseRowsBack(path, same ? scopeNow() : null, context.turnOff);
			return base(request, init);
		},
	});
	const remotely = callOn(remote);

	/**
	 * The phone has never been told (a first launch after an update): asked
	 * once, before a personal request could leave. With no answer the call
	 * fails as it would have failed itself.
	 */
	let learning: Promise<Protection> | null = null;
	const learn = () => {
		learning ??= remote.platform
			.me()
			.then((me) => protectionState.learn(accountScope(baseUrl, me.id), me))
			.finally(() => {
				learning = null;
			});
		return learning;
	};

	return clientOver(async (path, value, options) => {
		let protection = await input.protection();
		if (protection === "unknown") {
			// Who it is, and the keys at a sign-in: asked before anything is known.
			if (BEFORE_KNOWN.has(path[0] ?? ""))
				return remotely(path, value, options);
			protection = await learn();
		}
		if (protection === "unprotected") return remotely(path, value, options);
		const scope = scopeNow();
		const store = scope ? localStore.of(scope) : null;
		const { protectedClient } = router();
		return callOn(protectedClient(remote, store, stamps))(path, value, options);
	});
}
