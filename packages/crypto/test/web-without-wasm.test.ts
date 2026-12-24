// The library in a browser without WebAssembly (src/web.ts): it still loads,
// from the JavaScript build, and derives the known answers of the key vectors.
// In a process of its own, since the library tries WebAssembly first and leaves
// a rejected promise behind, which a browser only logs.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { fromHex, parseCredentialText, toBase64Url } from "../src";
import vectors from "../vectors/keys.vectors.json";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");

it("derives the vector's sign-in secret, and a new credential twice alike", () => {
	const master = vectors.masters[1];
	if (!master) throw new Error("vector missing");
	const kdf = {
		salt: toBase64Url(fromHex(master.salt)),
		memoryKiB: master.memoryKiB,
		passes: master.passes,
	};
	const run = spawnSync(
		resolve(root, "node_modules/.bin/tsx"),
		[
			resolve(here, "without-wasm.fixture.ts"),
			master.password,
			JSON.stringify(kdf),
		],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				NODE_OPTIONS: "--unhandled-rejections=none",
			},
		},
	);
	const out = JSON.parse(run.stdout || "null") as {
		wasm: boolean;
		secret: string;
		text: string;
	} | null;
	expect(out, run.stderr.slice(-400)).not.toBeNull();
	expect(out?.wasm).toBe(false);
	expect(out?.secret).toBe(toBase64Url(fromHex(master.authKey)));
	expect(parseCredentialText(out?.text ?? "")).not.toBeNull();
}, 120_000);
