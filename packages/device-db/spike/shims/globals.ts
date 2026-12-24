// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** The four Buffer calls the undo tokens and cursors make, and an empty process.env. */
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
export class Bytes extends Uint8Array {
	static of8(b: Uint8Array) { return new Bytes(b.buffer as ArrayBuffer, b.byteOffset, b.length); }
	static from(v: any, enc?: any): any {
		if (typeof v !== "string") return new Bytes(v);
		if (enc === "hex") return new Bytes((v.match(/../g) ?? []).map((x) => Number.parseInt(x, 16)));
		if (enc === "base64url" || enc === "base64") {
			const out: number[] = []; let acc = 0, bits = 0;
			for (const c of v.replace(/\+/g, "-").replace(/\//g, "_")) {
				const i = B64.indexOf(c); if (i < 0) continue;
				acc = ((acc << 6) | i) & 0xffffff; bits += 6;
				if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); }
			}
			return new Bytes(out);
		}
		return Bytes.of8(new TextEncoder().encode(v));
	}
	static alloc(n: number) { return new Bytes(n); }
	static byteLength(s: string) { return new TextEncoder().encode(s).length; }
	readUInt32BE(at = 0) { return new DataView(this.buffer, this.byteOffset).getUint32(at); }
	toString(enc?: string): string {
		if (enc === "hex") return Array.prototype.map.call(this, (x: number) => x.toString(16).padStart(2, "0")).join("");
		if (enc === "base64url") {
			let out = "", acc = 0, bits = 0;
			for (const b of this) { acc = ((acc << 8) | b) & 0xffffff; bits += 8; while (bits >= 6) { bits -= 6; out += B64[(acc >> bits) & 63]; } }
			return bits ? out + B64[(acc << (6 - bits)) & 63] : out;
		}
		return new TextDecoder().decode(this);
	}
}
const g = globalThis as any;
g.Buffer ??= Bytes;
g.process ??= { env: {} };
