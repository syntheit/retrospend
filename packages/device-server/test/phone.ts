/** The built bundle, evaluated the way Metro evaluates a CommonJS file, in a context with only what a phone has. */
import vm from "node:vm";
import type * as Bundle from "../src/bundle";

/**
 * What the app has besides the language, and who puts it there. Hermes has no
 * Buffer, process or crypto, so the bundle brings its own (aliases.ts). A name
 * goes here only once the app is known to have it before this file loads.
 */
const HOST = {
	console,
	/** React Native. */
	setTimeout,
	clearTimeout,
	AbortController,
	Blob,
	File,
	Headers,
	Response,
	fetch: () => {
		throw new Error("The device server made a request");
	},
	navigator: {},
	/** Hermes. */
	TextDecoder,
	TextEncoder,
	atob,
	/** Expo: its Metro polyfills (expo/virtual/streams.js) and expo/src/winter. */
	TransformStream,
	URL,
	URLSearchParams,
};

/** The language's own globals Hermes has. Left out: WeakRef, FinalizationRegistry, SharedArrayBuffer, Atomics, WebAssembly and Iterator. */
const LANGUAGE = [
	...["Array", "BigInt", "Boolean", "Date", "Error", "Function", "Map", "Math"],
	...["Number", "Object", "Promise", "Proxy", "Reflect", "RegExp", "Set"],
	...["String", "Symbol", "WeakMap", "WeakSet", "JSON", "Intl", "globalThis"],
	...["EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError"],
	...["URIError", "AggregateError", "ArrayBuffer", "DataView", "Float32Array"],
	...["Float64Array", "Int8Array", "Int16Array", "Int32Array", "Uint8Array"],
	...["Uint8ClampedArray", "Uint16Array", "Uint32Array", "BigInt64Array"],
	...["BigUint64Array", "NaN", "Infinity", "undefined", "isNaN", "isFinite"],
	...["parseInt", "parseFloat", "encodeURI", "encodeURIComponent"],
	...["decodeURI", "decodeURIComponent", "eval", "escape", "unescape"],
];
/** The parts of Intl Hermes has. */
const INTL = [
	"Collator",
	"DateTimeFormat",
	"NumberFormat",
	"getCanonicalLocales",
];

export const PHONE_GLOBALS: ReadonlySet<string> = new Set([
	...LANGUAGE,
	...Object.keys(HOST),
	// CommonJS, and a function's own.
	"module",
	"exports",
	"arguments",
]);

const wrapped = (code: string) => `(function (module, exports) {${code}\n})`;

/** The bundle beside the test's own code, as it sits beside the rest of the app. */
export function loadHere(code: string): typeof Bundle {
	const module = { exports: {} };
	vm.runInThisContext(wrapped(code))(module, module.exports);
	return module.exports as typeof Bundle;
}

export function loadOnPhone(code: string): {
	bundle: typeof Bundle;
	context: vm.Context;
} {
	const context = vm.createContext({ ...HOST });
	vm.runInContext(
		`for (const name of Object.getOwnPropertyNames(globalThis))
			if (!${JSON.stringify([...PHONE_GLOBALS])}.includes(name)) delete globalThis[name];
		for (const name of Object.getOwnPropertyNames(Intl))
			if (!${JSON.stringify(INTL)}.includes(name)) delete Intl[name];`,
		context,
	);
	const module = { exports: {} };
	vm.runInContext(wrapped(code), context, {
		filename: "device-server.js",
	})(module, module.exports);
	return { bundle: module.exports as typeof Bundle, context };
}
