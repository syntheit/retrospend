// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { nextCall } from "./seeded";
import type { Call } from "./scenario";

export type Entry = { route: string; input: unknown; body?: unknown; error?: unknown; ms: number };

/** Runs v1 procedures past the server's middleware: the contract's input and output schemas and the handler. */
export function runnerOf(
	routers: Record<string, Record<string, any>>,
	context: unknown,
	log: Entry[],
): Call {
	return async (route, input) => {
		const [group, name] = route.split(".") as [string, string];
		const procedure = routers[group]?.[name];
		const def = procedure?.["~orpc"];
		const entry: Entry = { route, input, ms: 0 };
		log.push(entry);
		nextCall();
		const at = performance.now();
		try {
			if (!def) throw new Error(`No route ${route}`);
			const parse = async (schema: any, v: unknown) => {
				if (!schema) return v;
				const r = await schema["~standard"].validate(v);
				if (r.issues) throw Object.assign(new Error(`schema: ${JSON.stringify(r.issues).slice(0, 500)}`), { code: "SCHEMA" });
				return r.value;
			};
			const parsed = await parse(def.inputSchema, input);
			const body = await def.handler({ context, input: parsed, path: [group, name], procedure, errors: {} });
			entry.body = JSON.parse(JSON.stringify((await parse(def.outputSchema, body)) ?? null));
			return entry.body;
		} catch (error) {
			const e = error as { name: string; code?: string; message: string; data?: unknown; stack?: string };
			entry.error = { code: e.code ?? e.name, message: e.message, data: JSON.parse(JSON.stringify(e.data ?? null)) };
			(entry as any).stack = e.stack;
			return {};
		} finally {
			entry.ms = performance.now() - at;
		}
	};
}
