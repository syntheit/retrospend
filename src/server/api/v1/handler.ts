import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { ORPCError, onError, type Router } from "@orpc/server";
import { ResponseHeadersPlugin } from "@orpc/server/plugins";
import { contract, IMPORT_MAX_BYTES } from "@retrospend/api-contract";
import {
	API_PREFIX,
	PROBLEM_CONTENT_TYPE,
} from "@retrospend/api-contract/common";
import { SECURITY_HEADERS } from "~/lib/security-headers";
import { assertNoSealedText } from "~/server/crypto/response-guard";
import { describeError } from "~/server/error-code";
import { resolvePrincipal } from "~/server/services/api-v1/principal.service";
import { notModifiedFor } from "./core/etag";
import { refuseCrossSite } from "./csrf";
import { encodeProblem, problem } from "./errors";
import type { V1InitialContext } from "./middleware";
import {
	enforceRateLimit,
	ipKey,
	RATE_LIMITS,
	refuseOverLimit,
	tokenKey,
} from "./rate-limit";
import { v1Router } from "./router";
import { mayCall } from "./scopes";
import { VAULT_WRITE_LIMIT, vaultWriteKey } from "./vault";
import { VAULT_WRITES_BODY_LIMIT, VAULT_WRITES_PATH } from "./vault/body-limit";

/** The biggest file field is the 10 MB import; the rest is form overhead. */
export const MULTIPART_LIMIT = IMPORT_MAX_BYTES + 1024 * 1024;

/** The one route src/proxy.ts does not run for: its body may be larger than what the proxy holds. */
const isOnVaultWrites = (request: Request) =>
	new URL(request.url).pathname.replace(/\/+$/, "") === VAULT_WRITES_PATH;
const isVaultWrite = (request: Request) =>
	request.method === "POST" && isOnVaultWrites(request);

/**
 * The byte limit of a request body, or null for a route with none of its own:
 * a multipart upload, and the vault's JSON batch. Every other JSON route is
 * left to the transport's limit.
 */
function uploadLimitOf(request: Request): number | null {
	const type = request.headers.get("content-type") ?? "";
	if (type.toLowerCase().startsWith("multipart/form-data"))
		return MULTIPART_LIMIT;
	return isVaultWrite(request) ? VAULT_WRITES_BODY_LIMIT : null;
}

/**
 * Refuses a vault write from someone who may not make one before a byte of its
 * body is read: the route's own checks (middleware.ts) run after the JSON is
 * parsed. They still run for a caller this lets through.
 */
async function refusedUnread(request: Request): Promise<Response | null> {
	const resHeaders = new Headers();
	try {
		const byAddress = ipKey(request.headers);
		await refuseOverLimit(byAddress, RATE_LIMITS.perIp, resHeaders);
		const caller = await resolvePrincipal(request.headers);
		if (!caller.ok) {
			// A caller who is let through is counted by the middleware.
			await enforceRateLimit(byAddress, RATE_LIMITS.perIp, resHeaders);
			throw problem("unauthenticated");
		}
		const { principal } = caller;
		refuseCrossSite(principal, request.headers);
		const { scope } = contract.vault.writes["~orpc"].meta;
		if (!scope || !mayCall(principal, scope))
			throw problem("missing_scope", undefined, { requiredScope: scope });
		const own = vaultWriteKey(principal.userId);
		await refuseOverLimit(
			tokenKey(principal),
			RATE_LIMITS.perToken,
			resHeaders,
		);
		await refuseOverLimit(own, VAULT_WRITE_LIMIT, resHeaders);
		return null;
	} catch (error) {
		logUnplanned("vault.writes", error);
		const known = error instanceof ORPCError ? error : problem("internal");
		return Response.json(encodeProblem(known), {
			status: known.status,
			headers: resHeaders,
		});
	}
}

/**
 * Stops an oversized upload before it is read into memory. A declared
 * Content-Length over the limit is refused at once (413); a body that does
 * not declare one is counted as it streams and cut off at the limit.
 */
async function capUpload(
	request: Request,
): Promise<{ request: Request; exceeded: () => boolean } | Response> {
	const limit = uploadLimitOf(request);
	if (limit === null || !request.body)
		return { request, exceeded: () => false };
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > limit)
		return Response.json(encodeProblem(problem("payload_too_large")), {
			status: 413,
		});
	// Before the count starts: counting reads the first chunk at once.
	const refused = isVaultWrite(request) && (await refusedUnread(request));
	if (refused) return refused;
	let seen = 0;
	let over = false;
	const counted = request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				seen += chunk.byteLength;
				if (seen > limit) {
					over = true;
					// An error, not terminate(): a cleanly ended stream hands the
					// parser whatever arrived, and a JSON prefix can parse and run.
					controller.error(new Error("payload_too_large"));
				} else controller.enqueue(chunk);
			},
		}),
	);
	return {
		// Built from its parts: Next hands over a Proxy of its request, and
		// `new Request(request, ...)` throws on one.
		request: new Request(request.url, {
			method: request.method,
			headers: request.headers,
			signal: request.signal,
			body: counted,
			duplex: "half",
		} as RequestInit),
		exceeded: () => over,
	};
}

/**
 * The server's line about a failure no code planned for, which the client hears
 * of as `internal` only. What a handler refuses on purpose has a code of its own.
 */
function logUnplanned(route: string, error: unknown): void {
	if (
		error instanceof ORPCError &&
		error.code !== "internal" &&
		error.code !== "INTERNAL_SERVER_ERROR"
	)
		return;
	console.error(`[api v1] ${route} failed: ${describeError(error)}`);
}

/** Errors are problem+json (RFC 9457); nothing here may be cached. */
function withProblemHeaders(res: Response): Response {
	const headers = new Headers(res.headers);
	if (res.status >= 400) headers.set("content-type", PROBLEM_CONTENT_TYPE);
	headers.set("cache-control", "no-store");
	return new Response(res.body, { status: res.status, headers });
}

/**
 * In tests, fails a JSON response that carries a sealed value. Does nothing
 * outside tests, so no body is read twice.
 */
async function guardSealedText(res: Response): Promise<void> {
	if (process.env.NODE_ENV !== "test") return;
	if (!(res.headers.get("content-type") ?? "").includes("json")) return;
	assertNoSealedText(
		await res
			.clone()
			.json()
			.catch(() => null),
		"v1",
	);
}

/** Builds a fetch handler for a v1 router (tests pass their own router). */
export function createV1Handler(
	// biome-ignore lint/suspicious/noExplicitAny: oRPC routers are typed per contract
	router: Router<any, V1InitialContext>,
) {
	const handler = new OpenAPIHandler<V1InitialContext>(router, {
		plugins: [new ResponseHeadersPlugin()],
		clientInterceptors: [
			onError((error, { path }) => logUnplanned(path.join("."), error)),
		],
		customErrorResponseBodyEncoder: encodeProblem,
	});

	async function answer(incoming: Request): Promise<Response> {
		const capped = await capUpload(incoming);
		if (capped instanceof Response) return withProblemHeaders(capped);
		const { request, exceeded } = capped;
		const { matched, response } = await handler.handle(request, {
			prefix: API_PREFIX,
			context: { headers: request.headers },
		});
		if (exceeded())
			return withProblemHeaders(
				Response.json(encodeProblem(problem("payload_too_large")), {
					status: 413,
				}),
			);
		const res = matched
			? response
			: Response.json(encodeProblem(problem("not_found")), { status: 404 });
		await guardSealedText(res);
		return withProblemHeaders(notModifiedFor(request, res) ?? res);
	}

	return async function handle(request: Request): Promise<Response> {
		const res = await answer(request);
		if (isOnVaultWrites(request))
			for (const [name, value] of Object.entries(SECURITY_HEADERS))
				res.headers.set(name, value);
		return res;
	};
}

export const handleV1Request = createV1Handler(v1Router);
