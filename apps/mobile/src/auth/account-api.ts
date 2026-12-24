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
import type { Protection } from "@/protection/state";
import { createTokenStore } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** Whether that account is protected when a request is made. Nothing reads it until the local router does. */
	protection: () => Promise<Protection>;
	/** The app adds what a 401 and a finished write mean to it. */
	fetch?: typeof globalThis.fetch;
}

export function createAccountApi(input: AccountApiInput): RetrospendClient {
	const tokens = createTokenStore(input.baseUrl);
	return createRetrospendClient({
		baseUrl: input.baseUrl,
		// Hermes has no crypto.randomUUID, and the server refuses a
		// write without a key (a sort or a setting saved from the phone).
		newIdempotencyKey: newClientId,
		authHeaders: async (): Promise<Record<string, string>> => {
			const token = await tokens.get();
			return token ? { authorization: `Bearer ${token}` } : {};
		},
		...(input.fetch && { fetch: input.fetch }),
	});
}
