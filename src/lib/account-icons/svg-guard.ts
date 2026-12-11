/**
 * The one owner of what an SVG file may contain before it is served from
 * public/ (the bundled logos and the flags). Both are drawn only through an
 * <img>, which never runs script, but the files are also reachable by URL, so
 * they are held to a closed list: known elements, no event handlers, no
 * links to anywhere but the file itself, no styles that can fetch. The
 * generator (scripts/gen-account-icons.mjs) refuses a file this module
 * refuses, and a test scans both folders, so a bad file never lands and a
 * later edit cannot slip one in.
 */

/** The elements a file may use. Everything else is refused. */
export const ALLOWED_ELEMENTS: readonly string[] = [
	"svg",
	"g",
	"path",
	"rect",
	"circle",
	"ellipse",
	"line",
	"polyline",
	"polygon",
	"defs",
	"linearGradient",
	"radialGradient",
	"stop",
	"clipPath",
	"mask",
	"use",
	"title",
];

/** Elements that can run script, fetch, or restyle from outside. */
export const REFUSED_ELEMENTS: readonly string[] = [
	"a",
	"animate",
	"animateTransform",
	"set",
	"foreignObject",
	"image",
	"style",
	"script",
	"iframe",
];

export const MAX_SVG_BYTES = 60 * 1024;

export type SvgElement = {
	type: "element";
	name: string;
	attrs: [name: string, value: string][];
	children: SvgNode[];
};
export type SvgNode =
	| SvgElement
	| { type: "text"; text: string }
	| { type: "comment"; text: string }
	| { type: "cdata"; text: string }
	| { type: "doctype"; text: string }
	| { type: "pi"; text: string };

/** A tag's opening, and then one attribute or the tag's end, read from where the cursor is. */
const OPEN = /<([A-Za-z_][\w.:-]*)/y;
const ATTR =
	/\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')|\s*(\/?>)/y;
/** An XML name after the "#": letters of any script, digits, and _ . : -. */
const ID = String.raw`#[\p{L}_][\p{L}\p{N}_.:-]*`;
const ID_REF = new RegExp(`^${ID}$`, "u");
/** CSS functions that take a URL or a picture from elsewhere (url( is checked on its own). */
const FETCHING_FUNCTION =
	/(?<![\w])(?:image-set|image|cross-fade|element|src)\s*\(/i;
const URL_REF = new RegExp(`^url\\(${ID}\\)`, "iu");

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
};

/** Decodes the five XML entities and numeric references; null on anything else. */
function decode(raw: string): string | null {
	let bad = false;
	const out = raw.replace(/&([^;&\s]*);?/g, (whole, body: string) => {
		if (!whole.endsWith(";")) {
			bad = true;
			return whole;
		}
		if (body in ENTITIES) return ENTITIES[body] as string;
		const num = /^#(\d+)$/.exec(body) ?? /^#x([0-9a-fA-F]+)$/.exec(body);
		if (num) {
			const code = Number.parseInt(
				num[1] as string,
				body.startsWith("#x") ? 16 : 10,
			);
			if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
		}
		bad = true;
		return whole;
	});
	return bad ? null : out;
}

export type ParsedSvg = { nodes: SvgNode[]; problems: string[] };

/**
 * A strict reader for the small subset of XML an SVG file uses. Anything it
 * cannot read is a problem, never skipped: an unreadable file is refused.
 */
export function parseSvg(source: string): ParsedSvg {
	const problems: string[] = [];
	const root: SvgNode[] = [];
	const stack: SvgElement[] = [];
	const push = (node: SvgNode) => {
		const top = stack[stack.length - 1];
		(top ? top.children : root).push(node);
	};
	let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
	const fail = (message: string) => {
		problems.push(message);
		i = source.length;
	};

	while (i < source.length) {
		const lt = source.indexOf("<", i);
		const textEnd = lt === -1 ? source.length : lt;
		if (textEnd > i) {
			const decoded = decode(source.slice(i, textEnd));
			if (decoded === null)
				return {
					nodes: root,
					problems: ["text has an unknown or broken entity"],
				};
			push({ type: "text", text: decoded });
		}
		if (lt === -1) break;
		i = lt;
		if (source.startsWith("<!--", i)) {
			const end = source.indexOf("-->", i + 4);
			if (end === -1) {
				fail("a comment is not closed");
				break;
			}
			push({ type: "comment", text: source.slice(i + 4, end) });
			i = end + 3;
		} else if (source.startsWith("<![CDATA[", i)) {
			const end = source.indexOf("]]>", i);
			if (end === -1) {
				fail("a CDATA section is not closed");
				break;
			}
			push({ type: "cdata", text: source.slice(i + 9, end) });
			i = end + 3;
		} else if (source.startsWith("<!", i)) {
			// A DOCTYPE: with an internal subset ([ ... ]) it can declare entities.
			const end = source.indexOf(">", i);
			if (end === -1) {
				fail("a declaration is not closed");
				break;
			}
			push({ type: "doctype", text: source.slice(i + 2, end) });
			i = end + 1;
		} else if (source.startsWith("<?", i)) {
			const end = source.indexOf("?>", i);
			if (end === -1) {
				fail("a processing instruction is not closed");
				break;
			}
			push({ type: "pi", text: source.slice(i + 2, end) });
			i = end + 2;
		} else if (source.startsWith("</", i)) {
			const end = source.indexOf(">", i);
			const name = end === -1 ? "" : source.slice(i + 2, end).trim();
			const top = stack.pop();
			if (!top || top.name !== name) {
				fail(`a closing tag </${name}> does not match`);
				break;
			}
			i = end + 1;
		} else {
			OPEN.lastIndex = i;
			const open = OPEN.exec(source);
			if (!open) {
				fail("a tag cannot be read");
				break;
			}
			const el: SvgElement = {
				type: "element",
				name: open[1] as string,
				attrs: [],
				children: [],
			};
			i += open[0].length;
			let selfClosed = false;
			for (;;) {
				ATTR.lastIndex = i;
				const attr = ATTR.exec(source);
				if (!attr) {
					fail(`the tag <${el.name}> has an attribute that cannot be read`);
					break;
				}
				if (attr[1] === undefined) {
					i += attr[0].length;
					selfClosed = attr[4] === "/>";
					break;
				}
				const name = attr[1];
				const value = decode((attr[2] ?? attr[3]) as string);
				if (value === null) {
					fail(`the attribute ${name} has an unknown or broken entity`);
					break;
				}
				if (el.attrs.some(([n]) => n === name)) {
					fail(`the attribute ${name} is repeated`);
					break;
				}
				el.attrs.push([name, value]);
				i += attr[0].length;
			}
			if (problems.length) break;
			push(el);
			if (!selfClosed) stack.push(el);
		}
	}
	if (stack.length && problems.length === 0)
		problems.push(`<${stack[stack.length - 1]?.name}> is not closed`);
	return { nodes: root, problems };
}

/** Whether a value, with its whitespace and control characters squeezed out, names a script or data scheme. */
function hasScheme(value: string): boolean {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: browsers ignore these inside a scheme, so the check must too
	const squeezed = value.replace(/[\s\u0000-\u001f]/g, "").toLowerCase();
	return /(javascript|vbscript|data):/.test(squeezed);
}

function checkValue(
	where: string,
	name: string,
	value: string,
	problems: string[],
) {
	if (hasScheme(value))
		problems.push(`${where} ${name} holds a script or data URL`);
	// CSS lets a backslash spell any letter (\75rl( is url(), so none is allowed.
	if (value.includes("\\"))
		problems.push(`${where} ${name} has a backslash`);
	if (/@import/i.test(value))
		problems.push(`${where} ${name} imports a stylesheet`);
	if (FETCHING_FUNCTION.test(value))
		problems.push(`${where} ${name} has a CSS function that fetches`);
	for (const match of value.matchAll(/url\(/gi)) {
		const tail = value.slice(match.index);
		if (!URL_REF.test(tail))
			problems.push(`${where} ${name} has a url( that is not url(#id)`);
	}
}

function checkElement(el: SvgElement, problems: string[]) {
	const where = `<${el.name}>`;
	if (!ALLOWED_ELEMENTS.includes(el.name))
		problems.push(`${where} is not an allowed element`);
	for (const [name, value] of el.attrs) {
		const local = name.slice(name.lastIndexOf(":") + 1).toLowerCase();
		if (name.toLowerCase().startsWith("on"))
			problems.push(`${where} has the event handler ${name}`);
		if (local === "href" && !ID_REF.test(value))
			problems.push(`${where} ${name} is not a #id reference`);
		checkValue(where, name, value, problems);
	}
	for (const child of el.children) {
		if (child.type === "element") checkElement(child, problems);
		else if (child.type === "text") {
			if (el.name !== "title" && child.text.trim() !== "")
				problems.push(`${where} holds text`);
		} else if (child.type === "cdata") problems.push(`${where} holds CDATA`);
		else if (child.type === "doctype")
			problems.push("a declaration inside the file");
		else if (child.type === "pi")
			problems.push("a processing instruction inside the file");
	}
}

/**
 * Every reason a file may not be served, or an empty list. The file must be a
 * single <svg> element, at most 60 KB, using only the allowed elements, with
 * no event handlers, no href other than "#id", no url( other than url(#id),
 * no other CSS function that fetches, no backslash in a value, and no
 * javascript:, vbscript: or data: value anywhere.
 */
export function checkSvg(source: string): string[] {
	const problems: string[] = [];
	const bytes = new TextEncoder().encode(source).length;
	if (bytes > MAX_SVG_BYTES) return [`${bytes} bytes is over ${MAX_SVG_BYTES}`];
	const { nodes, problems: parseProblems } = parseSvg(source);
	problems.push(...parseProblems);
	if (parseProblems.length) return problems;
	const elements = nodes.filter((n): n is SvgElement => n.type === "element");
	if (elements.length !== 1 || elements[0]?.name !== "svg")
		problems.push("the file is not a single <svg> element");
	nodes.forEach((n, index) => {
		if (n.type === "element") return;
		if (n.type === "text" && n.text.trim() === "") return;
		if (n.type === "comment") return;
		if (n.type === "pi" && index === 0 && /^xml\s/.test(n.text)) return;
		problems.push(`the file has a stray ${n.type} outside the <svg> element`);
	});
	for (const el of elements) checkElement(el, problems);
	return problems;
}
