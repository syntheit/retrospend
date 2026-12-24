/**
 * The few Buffer calls the undo tokens, page cursors and export make. Anything else
 * throws or does not typecheck, so a new use is noticed.
 */
import { fromBase64Url, toBase64Url } from "@retrospend/crypto/base64url";
import { fromHex, toHex } from "@retrospend/crypto/hex";

type Encoding = "utf8" | "hex" | "base64url" | "base64";
const no = (what: string): never => {
	throw new Error(`Buffer ${what} is not on a device`);
};

export class Buffer extends Uint8Array {
	static override from(
		value: string | ArrayLike<number> | Iterable<number>,
		encoding: unknown = "utf8",
	): Buffer {
		if (typeof value !== "string")
			return new Buffer(Uint8Array.from(value as ArrayLike<number>));
		if (encoding === "utf8") return new Buffer(new TextEncoder().encode(value));
		// Node drops what it cannot read; so an empty buffer, which matches nothing.
		if (encoding === "base64url")
			return new Buffer(fromBase64Url(value) ?? new Uint8Array());
		if (encoding === "hex") return new Buffer(fromHex(value));
		return no(`from ${String(encoding)}`);
	}

	override toString(encoding: Encoding = "utf8"): string {
		if (encoding === "utf8") return new TextDecoder().decode(this);
		if (encoding === "base64url") return toBase64Url(this);
		if (encoding === "hex") return toHex(this);
		if (encoding === "base64")
			return toBase64Url(this)
				.replaceAll("-", "+")
				.replaceAll("_", "/")
				.padEnd(Math.ceil(this.length / 3) * 4, "=");
		return no(`to ${String(encoding)}`);
	}
}
