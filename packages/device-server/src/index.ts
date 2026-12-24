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
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { KEPT_TABLES } from "@retrospend/api-contract/protection-inventory-plain";
import {
	placeOf,
	SERVER_PART,
} from "@retrospend/api-contract/protection-places";
import { isServerToken } from "./phone-signature";
import type { Outcome, PersonalStore } from "./types";

export type * from "./types";

const routes = new Map(
	listContractRoutes(contract).map((route) => [
		route.key.join("."),
		{
			place: placeOf(route),
			serverPart: SERVER_PART[route.key.join(".")],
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

/** Whether a protected account's phone refuses a call to this route, as it refuses one the contract does not have. */
export const isLocked = (path: readonly string[]): boolean =>
	(routes.get(path.join("."))?.place ?? "locked") === "locked";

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

type Fields = Record<string, unknown>;

/** The fields of the user row: what stays plain on the server, and the rest, which never leaves. */
function splitColumns(input: unknown): { plain: Fields; own: Fields } {
	const kept = KEPT_TABLES.User?.columns ?? [];
	const isPlain = (name: string) =>
		kept.includes(name) && !Object.hasOwn(SEALED_COLUMNS.User.columns, name);
	const fields = Object.entries((input ?? {}) as Fields);
	return {
		plain: Object.fromEntries(fields.filter(([name]) => isPlain(name))),
		own: Object.fromEntries(fields.filter(([name]) => !isPlain(name))),
	};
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
		const { token } = (input ?? {}) as Fields;
		if (route.serverPart === "token" && isServerToken(token))
			return remotely(path, input, options);

		const key = options.context.idempotencyKey ?? stamps.key();
		const read = async (what: readonly string[], given: unknown) =>
			answerOf(await store.read({ route: what, input: given }));
		const write = async (given: unknown) =>
			answerOf(
				await store.write({
					key,
					route: path,
					input: given,
					at: stamps.now().toISOString(),
					seed: await stamps.seed(),
				}),
			);
		if (!route.writes) return read(path, input);
		if (route.serverPart !== "columns") return write(input);

		const { plain, own } = splitColumns(input);
		if (Object.keys(plain).length === 0) return write(own);
		// The server first: when it refuses, nothing changes here either.
		const told = await remotely(path, plain, {
			...options,
			context: { ...options.context, idempotencyKey: key },
		});
		// The phone's copy of the user row is the server's to give.
		await store.sync().catch(() => undefined);
		const here =
			Object.keys(own).length > 0
				? await write(own)
				: await read(["settings", "get"], undefined);
		return { ...(told as Fields), ...splitColumns(here).own };
	});
}
