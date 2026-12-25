import { describe, expect, it } from "vitest";
import {
	isKnownBlocker,
	trustedTypeOf,
	type Violation,
} from "./trusted-types-known";

const at = (sample: string, sourceFile: string): Violation => ({
	directive: "require-trusted-types-for",
	sample,
	sourceFile: `http://localhost:3106${sourceFile}`,
});

const RUNTIME = "/_next/static/chunks/turbopack-0abc._.js";
const REACT_DOM = "/_next/static/chunks/1_react-dom-client_development_1.js";
const OURS = "/_next/static/chunks/src_components_thing_tsx_1._.js";
const RSC =
	"/_next/static/chunks/1_next_dist_compiled_react-server-dom-turbopack_1._.js";

describe("isKnownBlocker", () => {
	it.each([
		at("HTMLScriptElement src|/_next/static/chunks/abc", RUNTIME),
		at("HTMLScriptElement src|/_next/static/chunks/abc", REACT_DOM),
		at("Element innerHTML|[data-radix-select-viewport]{scrol", REACT_DOM),
		at("Element innerHTML|[data-radix-scroll-area-viewport]{", REACT_DOM),
		at("eval|Object.defineProperty(function", RSC),
	])("knows $sample", (violation) => {
		expect(isKnownBlocker(violation)).toBe(true);
	});

	it.each([
		at("HTMLScriptElement src|https://evil.example/x.js", RUNTIME),
		at("HTMLScriptElement src|https://evil.example/x.js", REACT_DOM),
		at("HTMLScriptElement src|/_next/static/chunks/abc", OURS),
		at("Element innerHTML|<img src=x onerror=alert(1)>", REACT_DOM),
		at("Element innerHTML|<b>planted</b>[data-radix-select", REACT_DOM),
		at("eval|fetch('https://evil.example')", REACT_DOM),
		at("Function|(\n) {\n\n})", RSC),
		{
			...at("HTMLScriptElement src|/_next/static/chunks/abc", RUNTIME),
			directive: "trusted-types",
		},
	])("does not know $directive $sample from $sourceFile", (violation) => {
		expect(isKnownBlocker(violation)).toBe(false);
	});
});

// The console report names only this type; it is matched to the event by it.
describe("trustedTypeOf", () => {
	it.each([
		["eval|x", "TrustedScript"],
		["Function|x", "TrustedScript"],
		["HTMLScriptElement textContent|x", "TrustedScript"],
		["HTMLScriptElement text|x", "TrustedScript"],
		["HTMLScriptElement src|x", "TrustedScriptURL"],
		["Worker constructor|x", "TrustedScriptURL"],
		["Element innerHTML|x", "TrustedHTML"],
	])("reads %s", (sample, type) => {
		expect(trustedTypeOf(at(sample, RUNTIME))).toBe(type);
	});
});
