/**
 * Prints what signs an account in: the secret a device derives from its
 * password with the values of the server's prelogin (packages/crypto). For
 * scripts that sign in over HTTP (api-smoke.sh). No typed password is sent.
 *
 *   SMOKE_EMAIL=... SMOKE_PASSWORD=... pnpm exec tsx scripts/sign-in-secret.ts https://staging.example
 */
import { KeyFlowError, signInSecretFor } from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";

async function main(): Promise<string> {
	const [url] = process.argv.slice(2);
	const { SMOKE_EMAIL: email, SMOKE_PASSWORD: password } = process.env;
	if (!url || !email || !password)
		throw new Error("needs a server url, SMOKE_EMAIL and SMOKE_PASSWORD");
	const answer = await signInSecretFor(
		{
			primitives: createWebPrimitives,
			prelogin: async () => {
				const res = await fetch(new URL("/api/v1/auth/prelogin", url), {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ email }),
				});
				if (res.status === 404) return { missing: true };
				if (!res.ok) throw new KeyFlowError("unavailable");
				return { body: await res.json() };
			},
			// It runs once and remembers nothing.
			records: {
				seen: { has: async () => false, set: async () => undefined },
				keys: {
					get: async () => null,
					set: async () => undefined,
					forget: async () => undefined,
				},
			},
		},
		password,
	);
	if (answer.form === "old")
		throw new Error("this account has not moved: sign in once on the web");
	return answer.secret;
}

main().then(
	(secret) => process.stdout.write(secret),
	(error: unknown) => {
		console.error(error instanceof Error ? error.message : "failed");
		process.exit(1);
	},
);
