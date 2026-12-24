/**
 * The client of a protected account: the same RetrospendClient, except that a
 * personal route is answered by the phone's own store and never becomes a
 * request, and a locked one is refused before there is one. Where a route goes
 * is protection-places' answer alone.
 */
import {
	callOn,
	clientOver,
	problemError,
	type RetrospendClient,
} from "@retrospend/api-client";
import { contract } from "@retrospend/api-contract";
import {
	isWriteMethod,
	listContractRoutes,
	PROBLEM_STATUS,
	type Problem,
	problemType,
} from "@retrospend/api-contract/common";
import { placeOf } from "@retrospend/api-contract/protection-places";
import type { Action, Outcome, PersonalStore } from "./types";

export type * from "./types";

const routes = new Map(
	listContractRoutes(contract).map((route) => [
		route.key.join("."),
		{
			place: placeOf(route),
			// A preview runs the write and rolls it back, so it is a read here.
			writes:
				isWriteMethod(route.method) &&
				!route.meta.previewOf &&
				!route.meta.readsOnly,
		},
	]),
);

/** Whether a call to this route goes out for a protected account. */
export const goesOut = (path: readonly string[]): boolean =>
	routes.get(path.join("."))?.place === "server";

/** The server's own answer to a route a protected account may not call (a test holds the two equal). */
export function protectedAccountError() {
	const status = PROBLEM_STATUS.protected_account;
	const body: Problem = {
		type: problemType("protected_account"),
		title: "Advanced protection is on",
		status,
		code: "protected_account",
	};
	return problemError(body, status);
}

/** The value, or the error the API client throws. A handler's refusal carries the API's body; one of the store's own (`locked`, `not_ready`) only a code. */
function answerOf(outcome: Outcome): unknown {
	if (outcome.ok) return outcome.value;
	const { code, status, data } = outcome.error;
	const body = { title: code, ...(data as object), code, status } as Problem;
	throw problemError(body, status);
}

/** What an action is stamped with when it is asked for. The app passes its own sources: Hermes has no crypto. */
export interface Stamps {
	/** An idempotency key for a write called without one. */
	key(): string;
	/** 32 random bytes, base64url. */
	seed(): Promise<string>;
	now(): Date;
}

/** `store` is null while none is open (no keys yet): personal routes are refused then. */
export function protectedClient(
	remote: RetrospendClient,
	store: PersonalStore | null,
	stamps: Stamps,
): RetrospendClient {
	const remotely = callOn(remote);
	return clientOver(async (path, input, options) => {
		const route = routes.get(path.join("."));
		if (route?.place === "server") return remotely(path, input, options);
		if (route?.place !== "phone" || !store) throw protectedAccountError();
		if (!route.writes)
			return answerOf(await store.read({ route: path, input }));
		const action: Action = {
			key: options.context.idempotencyKey ?? stamps.key(),
			route: path,
			input,
			at: stamps.now().toISOString(),
			seed: await stamps.seed(),
		};
		return answerOf(await store.write(action));
	});
}
