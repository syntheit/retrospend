// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { Bytes } from "./globals";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
const bytes = (v: string | Uint8Array) => (typeof v === "string" ? new TextEncoder().encode(v) : v);
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
class Hash {
	constructor(private h: any) {}
	update(v: string | Uint8Array) { this.h.update(bytes(v)); return this; }
	digest(enc?: string): any { const d = Bytes.of8(this.h.digest()); return enc ? d.toString(enc) : d; }
}
export const createHash = (a: string) => { if (a !== "sha256") throw new Error(a); return new Hash(sha256.create()); };
export const createHmac = (a: string, k: string | Uint8Array) => { if (a !== "sha256") throw new Error(a); return new Hash(hmac.create(sha256, bytes(k))); };
import { isSeeding, seededUUID } from "../seeded";
export const randomUUID = () => {
	if (isSeeding()) return seededUUID();
	const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
	b[6] = ((b[6] as number) & 15) | 64; b[8] = ((b[8] as number) & 63) | 128;
	const h = hex(b);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
export const randomBytes = (n: number) => Bytes.of8(globalThis.crypto.getRandomValues(new Uint8Array(n)));
export const timingSafeEqual = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const no = (n: string) => () => { throw new Error(`node:crypto ${n} on a device`); };
export const hkdfSync = no("hkdfSync"), createCipheriv = no("createCipheriv"), createDecipheriv = no("createDecipheriv"), scryptSync = no("scryptSync"), sign = no("sign"), createPrivateKey = no("createPrivateKey"), randomInt = no("randomInt"), createSecretKey = no("createSecretKey");
export default { createHash, createHmac, randomUUID, randomBytes, timingSafeEqual };
