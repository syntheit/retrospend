/**
 * Every write a signed-in person can send, read from where the app itself
 * keeps it: the contract's routes, the tRPC router and better-auth's own
 * endpoints. Each is sent the way its client sends it, over the real handler.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { contract, listContractRoutes } from "@retrospend/api-contract";
import { makeSignature } from "better-auth/crypto";
import SuperJSON from "superjson";
import { POST as trpcPost } from "~/app/api/trpc/[trpc]/route";
import { env } from "~/env";
import { appRouter } from "~/server/api/root";
import { call, MOBILE_SCOPES } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { OPEN_ROUTES } from "~/server/better-auth/open-routes";
import { freshIp } from "~/test/credentials";
import { adminDb } from "~/test/pg-harness";

export interface Sent {
	status: number;
	ok: boolean;
	/** The whole answer, headers too. */
	text: string;
}
export interface Write {
	name: string;
	/** The schema of its input; undefined when it takes none. */
	schema: unknown;
	/** Its schema names fields that this server means nobody to send: they are tried as well. */
	declaresTooMuch?: true;
	/** Not open on this server (open-routes.ts): whatever is sent, it is not found. */
	closed?: boolean;
	send(as: SignedIn, input: unknown): Promise<Sent>;
}

export interface SignedIn {
	cookie: string;
	bearer: string;
	/** The ids of the two sessions. */
	webSession: string;
	phoneSession: string;
}

/** A web and a phone session, both too young for better-auth to renew. */
export async function signIn(userId: string): Promise<SignedIn> {
	const make = async (extra: object) => {
		const token = randomBytes(24).toString("hex");
		const { id } = await adminDb.session.create({
			data: {
				id: randomUUID(),
				token,
				userId,
				expiresAt: new Date(Date.now() + 60 * 86_400_000),
				...extra,
			},
		});
		return { id, token };
	};
	const web = await make({});
	const phone = await make({
		scopes: MOBILE_SCOPES,
		clientId: "retrospend-mobile",
	});
	const signature = await makeSignature(
		web.token,
		env.BETTER_AUTH_SECRET ?? "",
	);
	return {
		cookie: `better-auth.session_token=${encodeURIComponent(`${web.token}.${signature}`)}`,
		bearer: `Bearer ${phone.token}`,
		webSession: web.id,
		phoneSession: phone.id,
	};
}

const answered = async (res: Response): Promise<Sent> => ({
	status: res.status,
	ok: res.status >= 200 && res.status < 300,
	text: `${JSON.stringify([...res.headers])}\n${await res.text()}`,
});

type Json = Record<string, unknown>;

/** A route that takes a file takes a form, with whatever else is in the body as text. */
function formOf(body: Json): FormData | null {
	if (!Object.values(body).some((v) => v instanceof Blob)) return null;
	const form = new FormData();
	for (const [key, value] of Object.entries(body))
		form.set(
			key,
			value instanceof Blob || typeof value === "string"
				? value
				: JSON.stringify(value),
		);
	return form;
}

/** `a[0][b]=1`: a query of an input with lists in it. */
function query(prefix: string, value: unknown): [string, string][] {
	if (Array.isArray(value))
		return value.flatMap((v, i) => query(`${prefix}[${i}]`, v));
	if (value && typeof value === "object" && !(value instanceof Date))
		return Object.entries(value).flatMap(([k, v]) =>
			query(prefix ? `${prefix}[${k}]` : k, v),
		);
	if (value === undefined) return [];
	return [
		[prefix, value instanceof Date ? value.toISOString() : String(value)],
	];
}

export const v1Writes = (): Write[] =>
	listContractRoutes(contract)
		.filter((route) => route.method !== "GET")
		.map((route) => ({
			name: `${route.method} ${route.path}`,
			schema: route.procedure["~orpc"].inputSchema,
			async send(as, input) {
				const given = (input ?? {}) as Json;
				// Two shapes of input: the path's part beside the rest, or `params` apart.
				const body = { ...given, ...(given.params as Json | undefined) };
				delete body.params;
				const path = (route.path ?? "").replace(/\{(\w+)\}/g, (_, key) => {
					const value = body[key] ?? "none";
					delete body[key];
					return encodeURIComponent(String(value));
				});
				const form = formOf(body);
				return answered(
					await call(path, {
						method: route.method,
						headers: { authorization: as.bearer, ...freshIp() },
						...(form ? { form } : { body }),
						idempotent: true,
					}),
				);
			},
		}));

type Procedures = Record<string, { _def: { type: string; inputs: unknown[] } }>;
const router = appRouter as unknown as {
	_def: { procedures: Procedures; _config: { isDev: boolean } };
};

export function trpcWrites(): Write[] {
	// A dev server waits up to half a second before each call.
	router._def._config.isDev = false;
	return Object.entries(router._def.procedures)
		.filter(([, procedure]) => procedure._def.type === "mutation")
		.map(([name, procedure]) => ({
			name,
			schema: procedure._def.inputs[0],
			send: async (as, input) =>
				answered(
					await trpcPost(
						new Request(`http://localhost/api/trpc/${name}`, {
							method: "POST",
							headers: {
								cookie: as.cookie,
								"content-type": "application/json",
								...freshIp(),
							},
							body: JSON.stringify(SuperJSON.serialize(input)),
						}) as never,
					),
				),
		}));
}

type Endpoint = {
	path?: string;
	options?: {
		method?: string | string[];
		body?: unknown;
		query?: unknown;
		metadata?: { SERVER_ONLY?: boolean };
	};
};

/** What better-auth routes over HTTP (better-call's createRouter leaves out the same), GET too: a link writes with one. The routes we close (open-routes.ts) are walked as well: they change nothing. */
export function authEndpoints(): Write[] {
	const origin = new URL(auth.options.baseURL ?? "").origin;
	return Object.values(auth.api as unknown as Record<string, Endpoint>)
		.filter((e) => e.path && !e.options?.metadata?.SERVER_ONLY)
		.flatMap((e) =>
			[e.options?.method ?? "GET"].flat().map((method) => ({
				name: `${method} ${e.path}`,
				schema: method === "GET" ? e.options?.query : e.options?.body,
				declaresTooMuch: true as const,
				closed: !OPEN_ROUTES.has(`${method} ${e.path}`),
				async send(as: SignedIn, input: unknown) {
					const body = { ...(input as Json | undefined) };
					const path = (e.path ?? "").replace(/:(\w+)/g, (_, key) =>
						encodeURIComponent(String(body[key] ?? "none")),
					);
					const search = method === "GET" ? query("", body) : [];
					return answered(
						await auth.handler(
							new Request(
								`${origin}/api/auth${path}?${new URLSearchParams(search)}`,
								{
									method,
									headers: {
										origin,
										cookie: as.cookie,
										"content-type": "application/json",
										...freshIp(),
									},
									...(method === "GET" ? {} : { body: JSON.stringify(body) }),
								},
							),
						),
					);
				},
			})),
		);
}
