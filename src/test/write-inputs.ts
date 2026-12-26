/**
 * The declared input of every write there is, for tests that check a rule on
 * all of them: the zod schemas of every tRPC mutation and every non-GET v1
 * route, walked property by property.
 */
import { contract, listContractRoutes } from "@retrospend/api-contract";
import { appRouter } from "~/server/api/root";

type Def = { type: string } & Record<string, unknown>;
export const defOf = (schema: unknown): Def =>
	(schema as { _zod: { def: Def } })._zod.def;

/** Zod wrappers that hold one inner schema and keep its path. */
const WRAPPERS = new Set([
	"optional",
	"nullable",
	"default",
	"prefault",
	"nonoptional",
	"readonly",
	"catch",
]);

/** The schemas directly under `schema`, other than an object's properties. */
export function inner(schema: unknown): unknown[] {
	const def = defOf(schema);
	if (WRAPPERS.has(def.type)) return [def.innerType];
	switch (def.type) {
		case "pipe":
			return [def.in, def.out];
		case "union":
			return def.options as unknown[];
		case "intersection":
			return [def.left, def.right];
		case "tuple":
			return def.items as unknown[];
		case "lazy":
			return [(def.getter as () => unknown)()];
		default:
			return [];
	}
}

/** True when `schema` takes a string somewhere in its wrappers (not in a child object or array). */
export function takesString(
	schema: unknown,
	seen = new Set<unknown>(),
): boolean {
	if (seen.has(schema)) return false;
	seen.add(schema);
	if (defOf(schema).type === "string") return true;
	return inner(schema).some((child) => takesString(child, seen));
}

export type Prop = { path: string; key: string; schema: unknown };

/** Every property of every object under `root`, with its dotted path (`[]` marks an array). */
export function properties(root: unknown): Prop[] {
	const out: Prop[] = [];
	const seen = new Set<unknown>();
	const walk = (schema: unknown, path: string) => {
		if (seen.has(schema)) return;
		seen.add(schema);
		const def = defOf(schema);
		if (def.type === "object") {
			for (const [key, prop] of Object.entries(
				def.shape as Record<string, unknown>,
			)) {
				const at = path ? `${path}.${key}` : key;
				out.push({ path: at, key, schema: prop });
				walk(prop, at);
			}
		} else if (def.type === "array") walk(def.element, `${path}[]`);
		else if (def.type === "record") walk(def.valueType, `${path}{}`);
		else for (const child of inner(schema)) walk(child, path);
	};
	walk(root, "");
	return out;
}

export type Input = { source: string; schema: unknown };

type TrpcProcedures = Record<
	string,
	{ _def: { type: string; inputs: unknown[] } }
>;

/** Every tRPC mutation input and every non-GET v1 route input. */
export function writeInputs(): Input[] {
	const procedures = (
		appRouter as unknown as { _def: { procedures: TrpcProcedures } }
	)._def.procedures;
	const inputs: Input[] = [];
	for (const [name, procedure] of Object.entries(procedures)) {
		if (procedure._def.type !== "mutation") continue;
		for (const schema of procedure._def.inputs)
			inputs.push({ source: `trpc ${name}`, schema });
	}
	for (const route of listContractRoutes(contract)) {
		const schema = route.procedure["~orpc"].inputSchema;
		if (route.method !== "GET" && schema)
			inputs.push({ source: `v1 ${route.method} ${route.path}`, schema });
	}
	return inputs;
}
