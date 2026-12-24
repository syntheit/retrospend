/** The fields a route's input can carry, as paths, read from its schema. For tests: nothing in the app needs it. */
import * as z from "zod";
import type { ContractEntry } from "../common/meta";

type Json = { [key: string]: unknown };

/** `a.b`, `list[].c`; `x.*` where any name goes. */
function walk(node: Json, root: Json, at: string, seen: readonly string[]) {
	const out: string[] = [];
	const ref = node.$ref as string | undefined;
	if (ref) {
		if (seen.includes(ref)) return [at];
		const target = ref
			.replace(/^#\/?/, "")
			.split("/")
			.filter(Boolean)
			.reduce<Json>((from, key) => from[key] as Json, root);
		return walk(target, root, at, [...seen, ref]);
	}
	const parts = [node.anyOf, node.oneOf, node.allOf].flatMap(
		(list) => (list as Json[] | undefined) ?? [],
	);
	for (const part of parts) out.push(...walk(part, root, at, seen));
	const under = (name: string) => (at ? `${at}.${name}` : name);
	for (const [name, child] of Object.entries((node.properties as Json) ?? {}))
		out.push(...walk(child as Json, root, under(name), seen));
	const free = node.additionalProperties;
	if (free && typeof free === "object")
		out.push(...walk(free as Json, root, under("*"), seen));
	else if (free === true) out.push(under("*"));
	const items = [node.items, node.prefixItems].flat().filter(Boolean) as Json[];
	for (const item of items) out.push(...walk(item, root, `${at}[]`, seen));
	return out.length > 0 ? out : [at];
}

export function inputPaths(route: ContractEntry): string[] {
	const { inputSchema } = route.procedure["~orpc"];
	if (!inputSchema) return [];
	const json = z.toJSONSchema(inputSchema as z.ZodType, {
		io: "input",
		unrepresentable: "any",
	}) as Json;
	return [...new Set(walk(json, json, "", []))].filter(Boolean).sort();
}
