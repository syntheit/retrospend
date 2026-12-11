import sharp from "sharp";

/**
 * The one owner of what a bundled PNG logo may be. A raster logo is never
 * copied from its source: the generator decodes it, draws it into a
 * 256 by 256 PNG again and keeps only the chunks that make the picture
 * (reencodePng), and a test holds every .png in public/images/account-logos
 * to checkPng, so a file with text, an embedded profile or another format
 * behind a .png name never lands. Build-time and test code only.
 */

export const PNG_SIZE = 256;
export const MAX_PNG_BYTES = 100 * 1024;

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The chunks a logo keeps: the picture, its palette and its transparency. No text, profile, time or size chunk. */
const KEPT_CHUNKS: readonly string[] = ["IHDR", "PLTE", "IDAT", "IEND", "tRNS"];

type Chunk = { type: string; start: number; end: number };

/** The chunks in order, or null when the lengths do not add up. */
function walk(png: Buffer): Chunk[] | null {
	const chunks: Chunk[] = [];
	let at = SIGNATURE.length;
	while (at < png.length) {
		if (at + 12 > png.length) return null;
		const end = at + 12 + png.readUInt32BE(at);
		if (end > png.length) return null;
		chunks.push({
			type: png.toString("latin1", at + 4, at + 8),
			start: at,
			end,
		});
		at = end;
	}
	return chunks;
}

/** Every reason a file is not a bundled logo PNG, or an empty list. */
export async function checkPng(png: Buffer): Promise<string[]> {
	if (png.length > MAX_PNG_BYTES)
		return [`${png.length} bytes is over ${MAX_PNG_BYTES}`];
	if (!png.subarray(0, SIGNATURE.length).equals(SIGNATURE))
		return ["the file does not start with the PNG signature"];
	const chunks = walk(png);
	if (!chunks) return ["the chunks of the file are cut short"];
	const problems: string[] = [];
	if (chunks[0]?.type !== "IHDR") problems.push("the first chunk is not IHDR");
	if (chunks[chunks.length - 1]?.type !== "IEND")
		problems.push("the last chunk is not IEND");
	for (const type of new Set(chunks.map((c) => c.type)))
		if (!KEPT_CHUNKS.includes(type))
			problems.push(`the ${type} chunk is not allowed`);
	if (problems.length) return problems;
	try {
		// The size comes from the header, and a wrong one is refused before any pixel is decoded.
		const meta = await sharp(png).metadata();
		if (meta.format !== "png") return [`it decodes as ${meta.format}, not png`];
		if (meta.width !== PNG_SIZE || meta.height !== PNG_SIZE)
			return [`it is ${meta.width} by ${meta.height}, not ${PNG_SIZE} square`];
		await sharp(png, { limitInputPixels: PNG_SIZE * PNG_SIZE })
			.raw()
			.toBuffer();
	} catch (e) {
		problems.push(`it does not decode: ${(e as Error).message}`);
	}
	return problems;
}

/**
 * A source PNG as the file that is bundled: decoded, drawn into 256 by 256
 * with its proportions kept (transparent where it does not reach), encoded
 * again, and stripped to the kept chunks. Throws when the input is not a PNG.
 */
export async function reencodePng(input: Buffer): Promise<Buffer> {
	if (!input.subarray(0, SIGNATURE.length).equals(SIGNATURE))
		throw new Error("the file is not a PNG");
	const meta = await sharp(input, { limitInputPixels: 4096 * 4096 }).metadata();
	if (meta.format !== "png") throw new Error(`it decodes as ${meta.format}`);
	const encoded = await sharp(input, { limitInputPixels: 4096 * 4096 })
		.resize(PNG_SIZE, PNG_SIZE, {
			fit: "contain",
			background: { r: 0, g: 0, b: 0, alpha: 0 },
			kernel: "lanczos3",
		})
		.ensureAlpha()
		.png({ compressionLevel: 9 })
		.toBuffer();
	const chunks = walk(encoded);
	if (!chunks) throw new Error("the re-encoded PNG is malformed");
	return Buffer.concat([
		SIGNATURE,
		...chunks
			.filter((c) => KEPT_CHUNKS.includes(c.type))
			.map((c) => encoded.subarray(c.start, c.end)),
	]);
}
