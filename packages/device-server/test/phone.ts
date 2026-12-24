/** The built bundle, evaluated the way Metro evaluates a CommonJS file, in a context with only what a phone has. */
import vm from "node:vm";
import type * as Bundle from "../src/bundle";

/**
 * Every global the bundle may use that ECMAScript does not define, and who puts
 * it on the phone. Hermes itself has no Buffer, process, structuredClone,
 * TransformStream or crypto. A name goes here only once the app is known to
 * have it before this bundle loads.
 */
export const PHONE_GLOBALS = {
	console,
	/** React Native. */
	setTimeout,
	clearTimeout,
	Headers,
	Blob,
	File,
	AbortController,
	performance,
	/** Hermes. */
	TextEncoder,
	/** Hermes (React Native 0.88). */
	TextDecoder,
	TransformStream,
	/** Expo (expo/src/winter). */
	URL,
	URLSearchParams,
};

export function loadOnPhone(
	code: string,
	more: Record<string, unknown> = {},
): { bundle: typeof Bundle; context: vm.Context } {
	const context = vm.createContext({ ...PHONE_GLOBALS, ...more });
	const module = { exports: {} };
	vm.runInContext(`(function (module, exports) {${code}\n})`, context, {
		filename: "device-server.js",
	})(module, module.exports);
	return { bundle: module.exports as typeof Bundle, context };
}
