/**
 * The mark on an undo token made on a phone. It is no secret: a token restores
 * the person's own rows on the person's own phones, so there is nobody to keep
 * out. It tells the phone's tokens, which hold titles and amounts, from the
 * server's, and every phone of the account reads it.
 */
import { sha256Hex } from "@retrospend/domain/sha256";
import { Buffer } from "./stubs/buffer";

export const phoneSignature = (purpose: string, value: string): string =>
	sha256Hex(`phone:${purpose}:${value}`);

/**
 * Whether a token is the server's: whole, and not marked by a phone. Anything
 * else stays here, where the handler refuses it.
 */
export function isServerToken(token: unknown): boolean {
	if (typeof token !== "string") return false;
	const [, data, mark] = /^([\w-]+)\.([0-9a-f]{64})$/.exec(token) ?? [];
	if (!data || !mark) return false;
	const text = Buffer.from(data, "base64url").toString();
	return text !== "" && phoneSignature("restoreToken", text) !== mark;
}
