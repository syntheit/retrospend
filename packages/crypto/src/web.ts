// The web and Node build: libsodium compiled to WebAssembly (the sumo build,
// which includes Argon2id). A separate entry so the mobile app, which uses
// the native build, never bundles it, and the web only loads it when a
// protection flow runs.
//
// A browser without WebAssembly (iOS Lockdown Mode, for one) gets the same
// library compiled to JavaScript: the same answers, with one Argon2id run in
// about 3 seconds instead of a tenth of one. It is a file of its own, three
// times the size, and no other browser loads it.
import sodium from "libsodium-wrappers-sumo";
import { createPrimitives, type SodiumLike } from "./primitives";

/** The libsodium module, ready to use. */
export async function loadWebSodium() {
	if ("WebAssembly" in globalThis) {
		await sodium.ready;
		return sodium;
	}
	const { default: inJavaScript } = await import("./libsodium-js.cjs");
	await inJavaScript.ready;
	return inJavaScript;
}

export async function createWebPrimitives() {
	return createPrimitives((await loadWebSodium()) as SodiumLike);
}
