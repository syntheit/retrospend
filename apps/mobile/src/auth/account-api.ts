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
import { localStore } from "@/protection/local-store";
import { type Protection, protectionState } from "@/protection/state";
import { createTokenStore } from "./token-store";

export interface AccountApiInput {
	baseUrl: string;
	/** Whose client it is; null while a sign-in is still reading who it is. */
	meId: () => string | null;
	/** Whether that account is protected, asked before every request. */
	protection: () => Promise<Protection>;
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
	const scopeNow = () => {
		const id = input.meId();
		return id ? accountScope(input.baseUrl, id) : null;
	};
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
		leaving: (path, { turnOff }) => refuseRowsBack(path, scopeNow(), turnOff),
		...(input.fetch && { fetch: input.fetch }),
	});
	const remotely = callOn(remote);

	/**
	 * The phone has never been told (a first launch after an update): asked
	 * once, before a personal request could leave. With no answer the call
	 * fails as it would have failed itself.
	 */
	let asking: Promise<Protection> | null = null;
	const ask = () => {
		asking ??= remote.platform
			.me()
			.then((me) =>
				protectionState.learn(accountScope(input.baseUrl, me.id), me),
			)
			.finally(() => {
				asking = null;
			});
		return asking;
	};

	return clientOver(async (path, value, options) => {
		let protection = await input.protection();
		if (protection === "unknown") {
			// Who it is, and the keys at a sign-in: asked before anything is known.
			if (BEFORE_KNOWN.has(path[0] ?? ""))
				return remotely(path, value, options);
			protection = await ask();
		}
		if (protection === "unprotected") return remotely(path, value, options);
		const scope = scopeNow();
		const store = scope ? localStore.of(scope) : null;
		const { protectedClient } = router();
		return callOn(protectedClient(remote, store, stamps))(path, value, options);
	});
}
