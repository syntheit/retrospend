import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HeadScript } from "./head-script";

describe("HeadScript", () => {
	it("is sent by the server with its nonce and its code unescaped", () => {
		const code = 'if (a >= 5 && a < 19) document.title = "x";';
		expect(
			renderToStaticMarkup(createElement(HeadScript, { code, nonce: "n1" })),
		).toBe(`<script nonce="n1">${code}</script>`);
	});
});
