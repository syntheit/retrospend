/** The names a script uses and does not define: what it needs to find as globals. */
import { parseSync } from "vite";

type Node = { type: string; [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	typeof (value as Node).type === "string";

/** Whether the identifier under `key` of `parent` only names a property or a label. */
const isNameOnly = (parent: Node | null, key: string) =>
	parent !== null &&
	((parent.type === "MemberExpression" &&
		key === "property" &&
		!parent.computed) ||
		(["Property", "MethodDefinition", "PropertyDefinition"].includes(
			parent.type,
		) &&
			key === "key" &&
			!parent.computed) ||
		["LabeledStatement", "BreakStatement", "ContinueStatement"].includes(
			parent.type,
		));

/**
 * Names used anywhere minus names declared anywhere. A global shadowed in some
 * other scope would be missed; a minifier's one and two letter names never
 * shadow one. `globalThis.x` counts as a use of `x`.
 */
export function freeNames(code: string): string[] {
	const used = new Set<string>();
	const declared = new Set<string>();
	const declare = (pattern: unknown): void => {
		if (Array.isArray(pattern)) for (const part of pattern) declare(part);
		if (!isNode(pattern)) return;
		if (pattern.type === "Identifier") declared.add(pattern.name as string);
		// The parts a pattern can hold: elements, properties, a default, a rest.
		for (const part of ["elements", "properties", "value", "argument", "left"])
			declare(pattern[part]);
	};
	const visit = (value: unknown, parent: Node | null, key: string): void => {
		if (Array.isArray(value))
			for (const item of value) visit(item, parent, key);
		if (!isNode(value)) return;
		if (
			value.type === "VariableDeclarator" ||
			/Function|^Class/.test(value.type)
		)
			declare(value.id);
		if (/Function/.test(value.type)) declare(value.params);
		if (value.type === "CatchClause") declare(value.param);
		if (value.type === "Identifier" && !isNameOnly(parent, key))
			used.add(value.name as string);
		if (
			value.type === "MemberExpression" &&
			isNode(value.object) &&
			value.object.name === "globalThis" &&
			isNode(value.property) &&
			!value.computed
		)
			used.add(value.property.name as string);
		for (const [name, child] of Object.entries(value))
			visit(child, value, name);
	};
	visit(parseSync("bundle.js", code).program, null, "");
	return [...used].filter((name) => !declared.has(name)).sort();
}
