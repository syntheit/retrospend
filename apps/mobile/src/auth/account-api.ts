// The phone's API v1 client for a signed-in account, made in one place for the
// app and for both background tasks (the push poll and the recurring poster).
// Every request of a signed-in phone leaves through a client from here, so the
// local router can answer a protected account's personal routes here, once.
// The clients made before there is an account (prelogin-lookup.ts,
// public-api.ts) are the only others; test/transport-owner.test.ts holds the
// list.
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import { newClientId } from "@/data/ids";
import { phoneStore } from "@/data/sqlite-store";
import type { Protection } from "@/protection/state";
import { withTimeout } from "./sign-in-secret";
import { createTokenStore, type TokenStore, tokenTag } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** Whether that account is protected when a request is made. Nothing reads it until the local router does. */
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

export function createAccountApi(input: AccountApiInput): RetrospendClient {
	const tokens = input.tokens ?? createTokenStore(input.baseUrl);
	const { baseUrl } = input;
	const base = input.fetch ?? ((request, init) => fetch(request, init));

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

	return createRetrospendClient({
		baseUrl,
		// Hermes has no crypto.randomUUID, and the server refuses a
		// write without a key (a sort or a setting saved from the phone).
		newIdempotencyKey: newClientId,
		authHeaders: async (): Promise<Record<string, string>> => {
			const token = await tokens.get();
			return token ? { authorization: `Bearer ${token}` } : {};
		},
		fetch: async (request, init) => {
			// The client always makes a Request. Copying it would use up its body on React Native.
			const { url, headers, signal } = request as Request;
			const token = headers.get("authorization")?.replace("Bearer ", "");
			const meId = input.meId();
			// Who it is may always be asked: that is how a session finds out.
			if (meId && token && !new URL(url).pathname.endsWith("/api/v1/me"))
				await unlessAborted(mustBeOf(meId, token), signal);
			return base(request, init);
		},
	});
}
