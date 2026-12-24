// Run by web-without-wasm.test.ts in a process of its own: WebAssembly is
// removed before anything loads, as in a browser that has none. Prints what the
// library derives, as JSON.
import type { Kdf } from "../src/client";

Reflect.deleteProperty(globalThis, "WebAssembly");

async function main(password: string, kdf: Kdf) {
	const { createWebPrimitives } = await import("../src/web");
	const { deriveSignInSecret, makeCredential } = await import("../src/client");
	const p = await createWebPrimitives();
	const ports = { primitives: async () => p };
	const secret = await deriveSignInSecret(ports, password, kdf);
	// Two more runs, in the memory the first one used.
	const { text } = await makeCredential(ports, password);
	console.log(
		JSON.stringify({ wasm: "WebAssembly" in globalThis, secret, text }),
	);
}

const [password = "", kdf = "{}"] = process.argv.slice(2);
void main(password, JSON.parse(kdf) as Kdf);
