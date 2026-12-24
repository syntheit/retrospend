/**
 * The part of jszip the export uses, without its compression: every file is
 * stored as it is (method 0), which any program opens. jszip itself is 100 KB
 * the phone would parse at every start of a protected account.
 */
import { Buffer } from "./buffer";

const encoder = new TextEncoder();
/** Names and texts are UTF-8. */
const UTF8 = 0x0800;
/** 1980-01-01, the first day a zip can say: a fixed one, as the files carry their own dates. */
const DAY = 0x0021;

const TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let bit = 0; bit < 8; bit++)
		c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
	return c >>> 0;
});

export function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const byte of bytes)
		c = (c >>> 8) ^ (TABLE[(c ^ byte) & 0xff] as number);
	return (c ^ 0xffffffff) >>> 0;
}

/** Little-endian fields: [value, bytes]. */
function fields(...parts: [value: number, size: 2 | 4][]): Uint8Array {
	const out = new Uint8Array(parts.reduce((sum, [, size]) => sum + size, 0));
	const view = new DataView(out.buffer);
	let at = 0;
	for (const [value, size] of parts) {
		if (size === 2) view.setUint16(at, value, true);
		else view.setUint32(at, value, true);
		at += size;
	}
	return out;
}

export default class JSZip {
	private readonly entries = new Map<string, Uint8Array>();

	file(name: string, text: string): this {
		this.entries.set(name, encoder.encode(text));
		return this;
	}

	async generateAsync(options: { type: "base64" }): Promise<string>;
	async generateAsync(options: { type: "nodebuffer" }): Promise<Buffer>;
	async generateAsync({
		type,
	}: {
		type: "base64" | "nodebuffer";
	}): Promise<Buffer | string> {
		const parts: Uint8Array[] = [];
		const directory: Uint8Array[] = [];
		let at = 0;
		const push = (list: Uint8Array[], ...chunks: Uint8Array[]) => {
			list.push(...chunks);
			return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
		};
		let listed = 0;
		for (const [name, data] of this.entries) {
			const title = encoder.encode(name);
			// Version, flags, method, time, day, checksum, size twice, name, extra.
			const about: [number, 2 | 4][] = [
				[20, 2],
				[UTF8, 2],
				[0, 2],
				[0, 2],
				[DAY, 2],
				[crc32(data), 4],
				[data.length, 4],
				[data.length, 4],
				[title.length, 2],
				[0, 2],
			];
			listed += push(
				directory,
				fields(
					[0x02014b50, 4],
					[20, 2],
					...about,
					[0, 2],
					[0, 2],
					[0, 2],
					[0, 4],
					[at, 4],
				),
				title,
			);
			at += push(parts, fields([0x04034b50, 4], ...about), title, data);
		}
		const count = this.entries.size;
		push(
			directory,
			fields(
				[0x06054b50, 4],
				[0, 2],
				[0, 2],
				[count, 2],
				[count, 2],
				[listed, 4],
				[at, 4],
				[0, 2],
			),
		);
		const all = new Uint8Array(at + listed + 22);
		let to = 0;
		for (const chunk of [...parts, ...directory]) {
			all.set(chunk, to);
			to += chunk.length;
		}
		const bytes = Buffer.from(all);
		return type === "base64" ? bytes.toString("base64") : bytes;
	}
}
