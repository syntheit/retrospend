import type { CSSProperties, ReactNode } from "react";

/** The part of a hast tree that shiki's `codeToHast` makes. */
export type HastNode =
	| { type: "root"; children: HastNode[] }
	| {
			type: "element";
			tagName: string;
			properties?: Record<string, unknown>;
			children: HastNode[];
	  }
	| { type: "text"; value: string };

/** `--shiki-light:#000;font-style:italic` as a React style object. */
function styleObject(css: string): CSSProperties {
	const style: Record<string, string> = {};
	for (const declaration of css.split(";")) {
		const colon = declaration.indexOf(":");
		if (colon === -1) continue;
		const name = declaration.slice(0, colon).trim();
		const key = name.startsWith("--")
			? name
			: name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
		style[key] = declaration.slice(colon + 1).trim();
	}
	return style;
}

/**
 * Highlighted code as React nodes, so that no string of markup reaches an HTML
 * sink: the docs re-render in the browser on client navigation, where Trusted
 * Types refuses such a string.
 */
export function hastToReact(node: HastNode, key = 0): ReactNode {
	if (node.type === "text") return node.value;
	if (node.type === "root") return node.children.map(hastToReact);
	const { class: className, style, tabindex } = node.properties ?? {};
	const Tag = node.tagName as "span";
	return (
		<Tag
			className={typeof className === "string" ? className : undefined}
			key={key}
			style={typeof style === "string" ? styleObject(style) : undefined}
			tabIndex={tabindex === undefined ? undefined : Number(tabindex)}
		>
			{node.children.map(hastToReact)}
		</Tag>
	);
}
