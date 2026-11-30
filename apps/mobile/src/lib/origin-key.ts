// A short key for a server, so what the phone keeps for one server (the
// bearer token, the sign-in cookie) can never be read back for another. The
// key is the SHA-256 of the origin (scheme, host, port; no path), cut to 32
// hex characters: valid in a SecureStore key, and the same on every launch.

import { sha256Hex } from "@retrospend/domain/sha256";

export { sha256Hex };

/** Scheme, host and port of a server URL, lowercased; no path or trailing slash. */
export function originOf(baseUrl: string): string {
	const match = /^([a-z][a-z\d+.-]*):\/\/([^/?#]+)/i.exec(baseUrl.trim());
	return match ? `${match[1]}://${match[2]}`.toLowerCase() : baseUrl.trim();
}

export function serverKey(baseUrl: string): string {
	return sha256Hex(originOf(baseUrl)).slice(0, 32);
}
