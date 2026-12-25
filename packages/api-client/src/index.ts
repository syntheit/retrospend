import { createORPCClient, ORPCError } from "@orpc/client";
import type { ContractRouterClient } from "@orpc/contract";
import { OpenAPILink } from "@orpc/openapi-client/fetch";
import {
	API_PREFIX,
	type Contract,
	contract,
	IDEMPOTENCY_HEADER,
	isWriteMethod,
	PROBLEM_CONTENT_TYPE,
	type Problem,
	REPLAY_ONLY_HEADER,
} from "@retrospend/api-contract";

/**
 * Per-call options. Writes need an idempotency key; keep the same key when
 * retrying one logical write so the server replays instead of writing twice.
 * A write called without one gets a fresh key, which is right for a user
 * action that is not retried (a button press) and wrong for a queued write:
 * an outbox passes its own stable key.
 */
export type CallContext = {
	idempotencyKey?: string;
	/** Only asks what the server answered to this key: the write never runs. */
	replayOnly?: true;
	/** The pass of a turn-off that is running (packages/device-server, turn-off.ts). Never sent. */
	turnOff?: object;
	/**
	 * Called with the server's own `Date` header of the answer (an HTTP date),
	 * so a caller can read the server's clock instead of the phone's.
	 */
	onServerTime?: (httpDate: string) => void;
};

export type RetrospendClient = ContractRouterClient<Contract, CallContext>;

/** `fetch`, or something in its place that also looks at the call. */
export type Send = (
	request: RequestInfo | URL,
	init: RequestInit | undefined,
	call: { path: readonly string[]; context: CallContext },
) => Promise<Response>;

export type ClientOptions = {
	/** Server origin, for example https://retrospend.app. */
	baseUrl: string;
	/** Credentials per request: `{ authorization: "Bearer ..." }` or `{ "x-api-key": ... }`. */
	authHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
	/** Sends every request, and is told which call it is for. A throw keeps the request here. */
	fetch?: Send;
	/**
	 * A fresh Idempotency-Key for a write called without one. Defaults to
	 * `crypto.randomUUID()` where it exists (browsers, Node); React Native
	 * has none, so pass one (expo-crypto) or give every write its own key.
	 */
	newIdempotencyKey?: () => string;
};

type RouteDef = { route?: { method?: string }; meta?: { scope?: string } };
function routeAt(path: readonly string[]): RouteDef | undefined {
	let node: unknown = contract;
	for (const key of path) node = (node as Record<string, unknown>)?.[key];
	return (node as { "~orpc"?: RouteDef } | undefined)?.["~orpc"];
}

/** Whether the route at this router path is a write (POST, PUT, PATCH, DELETE). */
export const isWriteRoute = (path: readonly string[]): boolean =>
	isWriteMethod(routeAt(path)?.route?.method ?? "POST");

/** Whether it answers anyone, so an answer says nothing about the session. */
export const isPublicRoute = (path: readonly string[]): boolean =>
	routeAt(path)?.meta?.scope === "public";

function isProblem(body: unknown): body is Problem {
	return (
		typeof body === "object" &&
		body !== null &&
		typeof (body as Problem).code === "string" &&
		typeof (body as Problem).status === "number"
	);
}

/**
 * Answers that mean the server did not take the write, so a resend that gets
 * one of them proves there is nothing to undo. A 409 (a replay it can not
 * give back) or a 5xx says nothing about whether it holds the write.
 */
export const NOT_STORED_STATUSES: readonly number[] = [400, 403, 404, 422];

/** The error a call throws for a problem body: from the server, or from a phone that answered itself. */
export function problemError(body: Problem, status: number) {
	return new ORPCError(body.code, {
		status,
		message: body.detail ?? body.title,
		data: body,
	});
}

/**
 * oRPC only parses `application/json` bodies, so relabel problem+json
 * (same JSON, RFC 9457 media type) before the link reads it.
 */
function problemAwareFetch(
	base: typeof globalThis.fetch,
): typeof globalThis.fetch {
	return async (input, init) => {
		const response = await base(input, init);
		const type = response.headers.get("content-type") ?? "";
		if (!type.startsWith(PROBLEM_CONTENT_TYPE)) return response;
		const headers = new Headers(response.headers);
		headers.set("content-type", "application/json");
		// React Native's fetch has no `response.body` stream: copying it would
		// send an empty body, and every problem would read as "cannot parse".
		return new Response(await response.text(), {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	};
}

/**
 * A typed /api/v1 client from the contract: no codegen. Errors arrive as
 * ORPCError whose `code` is the stable problem code and whose `data` is
 * the full problem+json body.
 */
export function createRetrospendClient(
	options: ClientOptions,
): RetrospendClient {
	const newKey: () => string | undefined =
		options.newIdempotencyKey ??
		(() => globalThis.crypto?.randomUUID?.() ?? undefined);
	const link = new OpenAPILink<CallContext>(contract, {
		url: `${options.baseUrl.replace(/\/$/, "")}${API_PREFIX}`,
		headers: async ({ context }, path) => {
			const key =
				context.idempotencyKey ?? (isWriteRoute(path) ? newKey() : undefined);
			return {
				...(await options.authHeaders?.()),
				...(key ? { [IDEMPOTENCY_HEADER]: key } : {}),
				...(context.replayOnly ? { [REPLAY_ONLY_HEADER]: "true" } : {}),
			};
		},
		fetch: async (request, init, callOptions, path) => {
			const send: Send = options.fetch ?? globalThis.fetch;
			const response = await problemAwareFetch((input, sent) =>
				send(input, sent, { path, context: callOptions.context }),
			)(request, init);
			const date = response.headers.get("date");
			if (date) callOptions.context.onServerTime?.(date);
			return response;
		},
		customErrorResponseBodyDecoder: (body, response) =>
			isProblem(body) ? problemError(body, response.status) : null,
	});
	return createORPCClient(link);
}

/** One call as a client makes it: the contract path, the input and the call's options. */
export type RouteCall = (
	path: readonly string[],
	input: unknown,
	options: { context: CallContext; signal?: AbortSignal },
) => Promise<unknown>;

/** A client whose every call goes to `answer`, for a caller that picks where each one goes. */
export function clientOver(answer: RouteCall): RetrospendClient {
	return createORPCClient<RetrospendClient>({
		call: (path, input, options) => answer(path, input, options) as never,
	});
}

/** The call `client` makes for a route: what `clientOver`'s `answer` passes on to. */
export const callOn =
	(client: RetrospendClient): RouteCall =>
	(path, input, options) => {
		let node: unknown = client;
		for (const key of path) node = (node as Record<string, unknown>)[key];
		return (node as (...call: unknown[]) => Promise<unknown>)(input, options);
	};
