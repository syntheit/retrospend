import { renderToStaticMarkup } from "react-dom/server";
import { codeToHast, codeToHtml } from "shiki";
import { describe, expect, it } from "vitest";
import { type HastNode, hastToReact } from "./hast-to-react";

const options = {
	lang: "bash",
	themes: { light: "github-light", dark: "github-dark" },
	defaultColor: false,
} as const;

/** One form for both writers: React and shiki escape and space differently. */
function canonical(html: string): string {
	const element = html.replace(
		/(style="[^"]*")|(&#x27;)|(&#39;)|(&apos;)/g,
		(match, style: string | undefined) =>
			style ? style.replace(/;(?=")/, "") : "'",
	);
	return element
		.replaceAll("&#x3C;", "&lt;")
		.replaceAll("&#x26;", "&amp;")
		.replaceAll("&quot;", '"')
		.replaceAll("&gt;", ">")
		.replaceAll("tabIndex=", "tabindex=");
}

describe("hastToReact", () => {
	it("renders the same markup as shiki's own HTML", async () => {
		const code = `# a <comment> & "quotes"\nexport A='b'\n\ndocker compose up -d`;
		const hast = (await codeToHast(code, options)) as unknown as HastNode;
		const ours = renderToStaticMarkup(hastToReact(hast));
		expect(canonical(ours)).toBe(canonical(await codeToHtml(code, options)));
	});
});
