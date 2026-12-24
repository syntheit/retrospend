/**
 * node:crypto for the personal routes: SHA-256 and HMAC in plain JavaScript
 * (@retrospend/domain/sha256) and random values from the run's seed.
 */
import { sha256Bytes } from "@retrospend/domain/sha256";
import { crypto, drawBytes } from "../world";
import { Buffer } from "./buffer";

type Data = string | Uint8Array;
const bytesOf = (data: Data): Uint8Array =>
	typeof data === "string" ? Buffer.from(data) : data;

class Digest {
	private readonly parts: number[] = [];
	constructor(private readonly finish: (bytes: number[]) => number[]) {}
	update(data: Data): this {
		for (const byte of bytesOf(data)) this.parts.push(byte);
		return this;
	}
	digest(): Buffer;
	digest(encoding: "hex" | "base64url"): string;
	digest(encoding?: "hex" | "base64url"): Buffer | string {
		const out = Buffer.from(this.finish(this.parts));
		return encoding ? out.toString(encoding) : out;
	}
}

function onlySha256(name: string): void {
	if (name !== "sha256") throw new Error(`${name} is not on a device`);
}

export function createHash(name: string): Digest {
	onlySha256(name);
	return new Digest(sha256Bytes);
}

const BLOCK = 64;

export function createHmac(name: string, secret: Data): Digest {
	onlySha256(name);
	const given = [...bytesOf(secret)];
	const key = given.length > BLOCK ? sha256Bytes(given) : given;
	const pad = (with_: number) =>
		Array.from({ length: BLOCK }, (_, i) => (key[i] ?? 0) ^ with_);
	return new Digest((bytes) =>
		sha256Bytes([...pad(0x5c), ...sha256Bytes([...pad(0x36), ...bytes])]),
	);
}

export const randomUUID = (): string => crypto.randomUUID();
export const randomBytes = (n: number): Buffer => Buffer.from(drawBytes(n));

/** Equal or not. There is no one to time it on the person's own phone. */
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array): boolean =>
	a.length === b.length && a.every((byte, i) => byte === b[i]);
