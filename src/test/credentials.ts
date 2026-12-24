/**
 * Sign-in credentials for the pg tests, and a sign-in the way today's clients
 * do it: the web's own code asks prelogin and sends what that says, against the
 * real routes. A test that uses it mocks next/headers (see the v1 harness).
 */
import { randomBytes } from "node:crypto";
import {
	ARGON2_DEFAULT,
	credentialText,
	signInSecret,
	toBase64Url,
} from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { signInSecretFor } from "~/lib/protection/sign-in-secret";
import { call } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";

const freshKdf = () => ({
	salt: toBase64Url(randomBytes(16)),
	...ARGON2_DEFAULT,
});

/** A credential of a random secret. Quick: the server cannot tell that no password gave it. */
export function madeCredential() {
	const credential = {
		kdf: freshKdf(),
		secret: signInSecret(randomBytes(32)),
	};
	return { ...credential, text: credentialText(credential) };
}

/** What a device makes of a typed password: the real Argon2id run. */
export async function deriveCredential(password: string) {
	const kdf = freshKdf();
	const secret = await deriveSignInSecret(
		{ primitives: createWebPrimitives },
		password,
		kdf,
	);
	return { kdf, secret, text: credentialText({ kdf, secret }) };
}

const BASE = new URL(auth.options.baseURL ?? "http://localhost:1997").origin;
let n = 0;
/** A sender of its own per request, so the per-address limits never count two tests together. */
export const freshIp = () => ({
	"x-forwarded-for": `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n++ & 255}`,
});

/** POST to one of better-auth's routes, over HTTP like a browser. */
export const authPost = (
	path: string,
	body: unknown,
	headers: Record<string, string> = {},
) =>
	auth.handler(
		new Request(`${BASE}/api/auth${path}`, {
			method: "POST",
			headers: {
				origin: BASE,
				"content-type": "application/json",
				...freshIp(),
				...headers,
			},
			body: JSON.stringify(body),
		}),
	);

/** Whether exactly this text signs in. */
export const accepts = async (
	email: string,
	password: string,
): Promise<boolean> =>
	(await authPost("/sign-in/email", { email, password })).status === 200;

/** Whether a person who types `password` signs in: prelogin, then the derived secret or the typed text. */
export async function signsIn(
	email: string,
	password: string,
): Promise<boolean> {
	const sent = await signInSecretFor(email, password, {
		deps: {
			storage: null,
			paint: async () => undefined,
			fetch: (async (_input, init) =>
				call("/auth/prelogin", {
					method: "POST",
					headers: freshIp(),
					body: JSON.parse(String(init?.body)),
				})) as typeof fetch,
		},
	});
	return accepts(email, sent);
}
