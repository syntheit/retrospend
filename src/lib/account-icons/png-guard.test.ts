import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { checkPng, MAX_PNG_BYTES, PNG_SIZE, reencodePng } from "./png-guard";

const DIR = join(REPO_ROOT, "public/images/account-logos");

/** The file without its pHYs chunk (sharp writes one; the bundled logos have none). */
function withoutPhys(file: Buffer): Buffer {
	const at = file.indexOf("pHYs", 8, "latin1") - 4;
	return Buffer.concat([file.subarray(0, at), file.subarray(at + 21)]);
}

const png = async (size = PNG_SIZE) =>
	withoutPhys(
		await sharp({
			create: {
				width: size,
				height: size,
				channels: 4,
				background: { r: 200, g: 30, b: 30, alpha: 1 },
			},
		})
			.png()
			.toBuffer(),
	);

const crcTable = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	return c >>> 0;
});
const crc32 = (body: Buffer) => {
	let crc = 0xffffffff;
	for (const byte of body)
		crc = (crcTable[(crc ^ byte) & 255] as number) ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
};

/** The file with one more chunk spliced in before IEND, with a valid CRC. */
function withChunk(file: Buffer, type: string, data: Buffer): Buffer {
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const chunk = Buffer.alloc(12 + data.length);
	chunk.writeUInt32BE(data.length, 0);
	body.copy(chunk, 4);
	chunk.writeUInt32BE(crc32(body), 8 + data.length);
	return Buffer.concat([file.subarray(0, -12), chunk, file.subarray(-12)]);
}

describe("the PNG logos", () => {
	it("each decode as a 256 by 256 PNG with only the picture's chunks", async () => {
		const files = readdirSync(DIR).filter((f) => f.endsWith(".png"));
		expect(files.length).toBeGreaterThan(0);
		for (const f of files)
			expect(await checkPng(readFileSync(join(DIR, f))), f).toEqual([]);
	});
});

describe("checkPng", () => {
	it("accepts a plain 256 by 256 PNG", async () => {
		expect(await checkPng(await png())).toEqual([]);
	});

	it("refuses HTML or SVG text behind a .png name", async () => {
		for (const text of [
			"<!doctype html><script>alert(1)</script>",
			'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
		])
			expect(await checkPng(Buffer.from(text))).toEqual([
				"the file does not start with the PNG signature",
			]);
	});

	it("refuses a text chunk, an embedded profile and any other extra chunk", async () => {
		const plain = await png();
		for (const type of ["tEXt", "iTXt", "zTXt", "iCCP", "eXIf", "pHYs", "tIME"])
			expect(
				await checkPng(withChunk(plain, type, Buffer.from("k\0v"))),
				type,
			).toEqual([`the ${type} chunk is not allowed`]);
	});

	it("refuses a small file that declares a huge size by its size, before decoding anything", async () => {
		const small = await png(8);
		// Rewrite the header (width, height) and its CRC: 15000 by 15000 declared, a few hundred bytes sent.
		const huge = Buffer.from(small);
		huge.writeUInt32BE(15000, 16);
		huge.writeUInt32BE(15000, 20);
		huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
		const started = Date.now();
		expect(await checkPng(huge)).toEqual([
			"it is 15000 by 15000, not 256 square",
		]);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("refuses another size, a cut-off file and a file over the size cap", async () => {
		expect((await checkPng(await png(128)))[0]).toMatch(/128 by 128/);
		const plain = await png();
		expect(await checkPng(plain.subarray(0, plain.length - 20))).not.toEqual(
			[],
		);
		expect((await checkPng(Buffer.alloc(MAX_PNG_BYTES + 1)))[0]).toMatch(
			/is over/,
		);
	});
});

describe("reencodePng", () => {
	it("draws a source of another size into 256 by 256, keeps its proportions, and keeps no extra chunk", async () => {
		const wide = withChunk(
			await sharp({
				create: { width: 400, height: 200, channels: 3, background: "#0075eb" },
			})
				.png()
				.toBuffer(),
			"tEXt",
			Buffer.from("author\0someone"),
		);
		const out = await reencodePng(wide);
		expect(await checkPng(out)).toEqual([]);
		const { data } = await sharp(out)
			.raw()
			.toBuffer({ resolveWithObject: true });
		// A 2:1 picture fits the width: the top rows are left transparent, the middle is filled.
		expect(data[3]).toBe(0);
		expect(data[(128 * 256 + 128) * 4 + 3]).toBe(255);
	});

	it("refuses what is not a PNG, even when sharp can read it", async () => {
		const jpeg = await sharp({
			create: { width: 8, height: 8, channels: 3, background: "#fff" },
		})
			.jpeg()
			.toBuffer();
		await expect(reencodePng(jpeg)).rejects.toThrow("not a PNG");
		await expect(reencodePng(Buffer.from("<svg/>"))).rejects.toThrow();
	});
});
