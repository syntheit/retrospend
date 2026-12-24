/**
 * What the app sends for a new password, made here for the accounts the setup
 * signs up over HTTP: sign-up takes no typed text.
 */
// Deep paths: see keyed-user.ts.
import { makeCredential } from "../../packages/crypto/src/client/credential";
import { createWebPrimitives } from "../../packages/crypto/src/web";

export const newPasswordText = async (password: string): Promise<string> =>
	(await makeCredential({ primitives: createWebPrimitives }, password)).text;
