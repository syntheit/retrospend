import { parseSvg, type SvgElement, type SvgNode } from "./svg-guard";

/**
 * Brings a vendor's SVG down to what svg-guard allows, for the generator
 * only: drops editor data (Inkscape, Sodipodi, RDF metadata, comments, a
 * DOCTYPE) and turns a stylesheet of plain `.class` rules into the style
 * attribute of each element that uses the class. Path data and every
 * drawing attribute are copied as they are. Anything it cannot turn into
 * the same drawing throws, so the guard decides about the rest, not this.
 */

const EDITOR_PREFIXES = ["sodipodi", "inkscape", "rdf", "cc", "dc"];
const prefixOf = (name: string) =>
	name.includes(":") ? name.slice(0, name.indexOf(":")) : "";

/** A rule for some classes or some element names (a bare name has lower weight). */
type Rule = { classes: string[]; tags: string[]; declarations: string };

function parseStylesheet(css: string): Rule[] {
	const rules: Rule[] = [];
	const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
	let at = 0;
	for (;;) {
		const rest = clean.slice(at);
		if (rest.trim() === "") return rules;
		// Only `selectors { declarations }`, back to back: an at-rule, a nested
		// block or text between rules is something it cannot reproduce.
		const m = /^\s*([^{}@]+)\{([^{}@]*)\}/.exec(rest);
		if (!m)
			throw new Error(
				`the stylesheet holds more than class rules: ${rest.trim().slice(0, 40)}`,
			);
		at += m[0].length;
		const rule: Rule = { classes: [], tags: [], declarations: "" };
		for (const selector of (m[1] as string).split(",").map((s) => s.trim())) {
			const cls = /^\.([A-Za-z_][\w-]*)$/.exec(selector)?.[1];
			const tag = /^([A-Za-z][\w-]*)$/.exec(selector)?.[1];
			if (cls) rule.classes.push(cls);
			else if (tag) rule.tags.push(tag);
			else
				throw new Error(
					`a style rule is not a plain class or name rule: ${selector}`,
				);
		}
		rules.push({
			...rule,
			declarations: (m[2] as string).trim().replace(/;$/, ""),
		});
	}
}

const textOf = (el: SvgElement) =>
	el.children
		.map((c) => (c.type === "text" || c.type === "cdata" ? c.text : ""))
		.join("");

function collectRules(nodes: SvgNode[], rules: Rule[]) {
	for (const n of nodes) {
		if (n.type !== "element") continue;
		if (n.name === "style") rules.push(...parseStylesheet(textOf(n)));
		else collectRules(n.children, rules);
	}
}

function clean(nodes: SvgNode[], rules: Rule[]): SvgNode[] {
	const out: SvgNode[] = [];
	for (const n of nodes) {
		if (n.type === "comment" || n.type === "doctype" || n.type === "pi")
			continue;
		if (n.type !== "element") {
			out.push(n);
			continue;
		}
		if (
			n.name === "style" ||
			n.name === "metadata" ||
			n.name === "desc" ||
			EDITOR_PREFIXES.includes(prefixOf(n.name))
		)
			continue;
		const attrs: [string, string][] = [];
		let classes: string[] = [];
		let style = "";
		for (const [name, value] of n.attrs) {
			const prefix = prefixOf(name);
			if (EDITOR_PREFIXES.includes(prefix)) continue;
			if (prefix === "xmlns" && EDITOR_PREFIXES.includes(name.slice(6)))
				continue;
			if (name === "xmlns:svg" || name === "xml:space") continue;
			if (name === "class") classes = value.split(/\s+/).filter(Boolean);
			else if (name === "style") style = value;
			else attrs.push([name, value]);
		}
		const hits = (r: Rule) => ({
			byTag: r.tags.includes(n.name),
			byClass: r.classes.some((c) => classes.includes(c)),
		});
		const fromRules = [
			...rules.filter((r) => hits(r).byTag),
			...rules.filter((r) => hits(r).byClass),
		].map((r) => r.declarations);
		const merged = [...fromRules, style.trim().replace(/;$/, "")]
			.filter(Boolean)
			.join(";");
		if (merged) attrs.push(["style", merged]);
		out.push({ ...n, attrs, children: clean(n.children, rules) });
	}
	return out;
}

const escapeAttr = (v: string) =>
	v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const escapeText = (v: string) =>
	v.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function write(node: SvgNode): string {
	if (node.type === "text") return escapeText(node.text);
	if (node.type !== "element") return "";
	const attrs = node.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join("");
	const inner = node.children.map(write).join("");
	return inner === "" && node.children.length === 0
		? `<${node.name}${attrs}/>`
		: `<${node.name}${attrs}>${inner}</${node.name}>`;
}

/** The cleaned file as text, or a throw when it cannot be read or restyled. */
export function normalizeSvg(source: string): string {
	const { nodes, problems } = parseSvg(source);
	if (problems.length) throw new Error(problems.join("; "));
	const rules: Rule[] = [];
	collectRules(nodes, rules);
	const root = nodes.find((n): n is SvgElement => n.type === "element");
	if (!root) throw new Error("the file has no element");
	const [cleaned] = clean([root], rules);
	return `${write(cleaned as SvgNode)}\n`;
}
