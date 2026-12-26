/** The check that lets only the stored form of an account picture reach a decoder. */
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import {
	ACCOUNT_ICON_SIZE,
	isStoredAccountIcon,
	processAccountIcon,
} from "./image-processing";

const flat = (width: number, height: number) =>
	sharp({ create: { width, height, channels: 3, background: "#336699" } });

/** Without transparency (one chunk) and with it (VP8X, ALPH, VP8). */
let plain: Buffer;
let seeThrough: Buffer;
beforeAll(async () => {
	plain = await processAccountIcon(await flat(256, 256).png().toBuffer());
	seeThrough = await processAccountIcon(await flat(40, 20).png().toBuffer());
});

const frameOf = (file: Buffer) => file.indexOf("VP8 ") + 8;

/** A copy with its size written again, after `change`. */
function changed(file: Buffer, change: (copy: Buffer) => Buffer | undefined) {
	const copy = Buffer.from(file);
	const made = change(copy) ?? copy;
	made.writeUInt32LE(made.length - 8, 4);
	return made;
}

const webpOf = (width: number, height: number) =>
	flat(width, height).webp().toBuffer();

describe("a stored account picture", () => {
	it("is what the writer makes, opaque or not, and nothing larger than its square", async () => {
		expect(plain.indexOf("VP8X")).toBe(-1);
		expect(seeThrough.indexOf("VP8X")).toBe(12);
		for (const file of [plain, seeThrough, await webpOf(1, 1)])
			expect(isStoredAccountIcon(file)).toBe(true);
		const side = ACCOUNT_ICON_SIZE;
		expect(isStoredAccountIcon(await webpOf(side + 1, side))).toBe(false);
		expect(isStoredAccountIcon(await webpOf(side, side + 1))).toBe(false);
	});

	it("may have a part of an odd length, which is padded", () => {
		const data = seeThrough.indexOf("ALPH") + 8;
		const size = seeThrough.readUInt32LE(data - 4);
		expect(size % 2).toBe(0);
		const odd = changed(seeThrough, (copy) => {
			copy.writeUInt32LE(size + 1, data - 4);
			return Buffer.concat([
				copy.subarray(0, data + size),
				Buffer.alloc(2),
				copy.subarray(data + size),
			]);
		});
		expect(isStoredAccountIcon(odd)).toBe(true);
	});

	it("is no other format", async () => {
		for (const file of [
			await flat(8, 8).png().toBuffer(),
			await flat(8, 8).jpeg().toBuffer(),
			await flat(8, 8).webp({ lossless: true }).toBuffer(),
			Buffer.from("no image"),
			Buffer.alloc(0),
		])
			expect(isStoredAccountIcon(file)).toBe(false);
	});

	it.each([
		["another container", () => changed(plain, (c) => void c.write("XIFF"))],
		[
			"a length the header does not name",
			() => {
				const copy = Buffer.from(plain);
				copy.writeUInt32LE(copy.length, 4);
				return copy;
			},
		],
		[
			"a part behind the frame",
			() =>
				changed(plain, (c) => Buffer.concat([c, Buffer.from("XMP \0\0\0\0")])),
		],
		["metadata", () => changed(seeThrough, (c) => void c.writeUInt8(0x30, 20))],
		[
			"animation",
			() => changed(seeThrough, (c) => void c.writeUInt8(0x12, 20)),
		],
		[
			"a longer first part",
			() =>
				changed(seeThrough, (c) => {
					c.writeUInt32LE(12, 16);
					return Buffer.concat([
						c.subarray(0, 30),
						Buffer.alloc(2),
						c.subarray(30),
					]);
				}),
		],
		[
			"a canvas wider than its frame",
			() => changed(seeThrough, (c) => void c.writeUIntLE(4095, 24, 3)),
		],
		[
			"a canvas taller than its frame",
			() => changed(seeThrough, (c) => void c.writeUIntLE(4095, 27, 3)),
		],
		[
			"no start code",
			() => changed(plain, (c) => void c.writeUInt8(0, frameOf(c) + 3)),
		],
		[
			"a frame cut short",
			() =>
				changed(seeThrough, (c) => {
					c.writeUInt32LE(4, frameOf(c) - 4);
					return c.subarray(0, frameOf(c) + 4);
				}),
		],
		["a name with no length", () => changed(plain, (c) => c.subarray(0, 16))],
	])("has no %s", (_, file) => {
		expect(isStoredAccountIcon(file())).toBe(false);
	});
});
