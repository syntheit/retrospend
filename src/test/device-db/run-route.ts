/**
 * Runs v1 procedures past the server's middleware, on either side: the
 * contract's input schema, the handler, the output schema. What comes back is
 * what JSON carries; a refusal is its code, message and data.
 */
import type { Principal } from "~/server/services/api-v1/principal.service";
import { seedIds, stopSeeding } from "./seeded-ids";

/** A v1 router by group and route, as both sides build it. */
// biome-ignore lint/suspicious/noExplicitAny: each procedure is typed by its own contract
export type Routers = Record<string, Record<string, any>>;

export interface Answer {
	route: string;
	input: unknown;
	body?: unknown;
	refused?: { code: string; message: string; data: unknown };
	/** Where an unexpected error came from. */
	stack?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: a scenario reads answers of every shape
export type Call = (route: string, input?: unknown) => Promise<any>;

type Schema = {
	"~standard": {
		validate(v: unknown): Promise<{ value?: unknown; issues?: unknown }>;
	};
};

async function parsed(schema: Schema | undefined, v: unknown, what: string) {
	if (!schema) return v;
	const out = await schema["~standard"].validate(v);
	if (out.issues)
		throw new Error(`${what}: ${JSON.stringify(out.issues).slice(0, 600)}`);
	return out.value;
}

const asJson = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

export const principalOf = (userId: string): Principal => ({
	kind: "mobile",
	userId,
	role: "USER",
	scopes: [],
	sessionScopes: [],
	tokenId: "parity",
	expiresAt: null,
	clientId: null,
	protected: false,
});

/** A caller of `routers` that writes every answer to `log`. */
export function callerOf(
	routers: Routers,
	user: { db: unknown; timeZone: string; userId: string; ledger: number },
	log: Answer[],
): Call {
	const context = {
		headers: new Headers(),
		user: {
			db: user.db,
			timeZone: user.timeZone,
			principal: principalOf(user.userId),
		},
	};
	return async (route, input) => {
		const [group = "", name = ""] = route.split(".");
		const procedure = routers[group]?.[name];
		if (!procedure) throw new Error(`No route ${route}`);
		const def = procedure["~orpc"];
		const answer: Answer = { route, input: asJson(input) };
		log.push(answer);
		seedIds(user.ledger, log.length);
		// A wrong input is the scenario's mistake, so it fails the run.
		const given = await parsed(def.inputSchema, input, `${route} input`);
		try {
			const out = await def.handler({
				context,
				input: given,
				path: [group, name],
				procedure,
				errors: {},
			});
			answer.body = asJson(
				await parsed(def.outputSchema, out, `${route} output`),
			);
			return answer.body;
		} catch (error) {
			const e = error as Error & { code?: string; data?: unknown };
			answer.refused = {
				code: e.code ?? e.name,
				message: e.message,
				data: asJson(e.data),
			};
			answer.stack = e.stack;
			return {};
		} finally {
			stopSeeding();
		}
	};
}
