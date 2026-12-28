import sharp from "sharp";
import { describeError } from "~/server/error-code";

const IMAGE_SIGNATURES: Record<string, number[]> = {
	jpeg: [0xff, 0xd8, 0xff],
	png: [0x89, 0x50, 0x4e, 0x47],
	webp: [0x52, 0x49, 0x46, 0x46], // RIFF header - also check bytes 8-11 for "WEBP"
	gif: [0x47, 0x49, 0x46], // "GIF"
};

export function validateImageBytes(buffer: Buffer): {
	valid: boolean;
	format: string | null;
} {
	if (buffer.length < 4) return { valid: false, format: null };

	for (const [format, signature] of Object.entries(IMAGE_SIGNATURES)) {
		const matches = signature.every((byte, i) => buffer[i] === byte);
		if (!matches) continue;

		// Extra check for WebP: bytes 8-11 must be "WEBP"
		if (format === "webp") {
			if (buffer.length < 12) return { valid: false, format: null };
			const webpMarker = [0x57, 0x45, 0x42, 0x50]; // "WEBP"
			const hasWebpMarker = webpMarker.every(
				(byte, i) => buffer[8 + i] === byte,
			);
			if (!hasWebpMarker) continue;
		}

		return { valid: true, format };
	}

	return { valid: false, format: null };
}

/** What a client reads for any image the server cannot use. */
export const INVALID_IMAGE_MESSAGE =
	"Invalid image format. Accepted formats: JPEG, PNG, WebP, GIF";

function assertValidImage(buffer: Buffer): void {
	const { valid } = validateImageBytes(buffer);
	if (!valid) throw new Error(INVALID_IMAGE_MESSAGE);
}

/**
 * Runs the re-encode. The image library's own failure text (a corrupt file
 * with a good header) is the server's business: the client gets the one
 * stable sentence and the reason is logged. Buffer input, so no path or name.
 */
async function reencode(run: () => Promise<Buffer>): Promise<Buffer> {
	try {
		return await run();
	} catch (error) {
		console.error(
			"[image] could not re-encode:",
			describeError(error),
		);
		throw new Error(INVALID_IMAGE_MESSAGE);
	}
}

export async function processAvatar(input: Buffer): Promise<Buffer> {
	assertValidImage(input);

	return reencode(() =>
		sharp(input)
			.rotate() // apply EXIF orientation before metadata is stripped
			.resize(400, 400, { fit: "cover", position: "centre" })
			.webp({ quality: 80 })
			.toBuffer(),
	);
}

export async function processProjectImage(input: Buffer): Promise<Buffer> {
	assertValidImage(input);

	return reencode(() =>
		sharp(input)
			.rotate()
			.resize(400, 400, { fit: "cover", position: "centre" })
			.webp({ quality: 80 })
			.toBuffer(),
	);
}

/** The side of the square every account picture is stored as. */
export const ACCOUNT_ICON_SIZE = 256;

/**
 * Whether the file has the shape of what `processAccountIcon` stores: one lossy
 * WebP frame of at most its square, with its transparency if it has any, and no
 * metadata, animation or other part. Read from the chunk headers by hand: a
 * decoder's own look at a header already costs what a hostile file asks of it
 * (compressed PNG text, for one).
 */
export function isStoredAccountIcon(file: Buffer): boolean {
	const nameAt = (at: number) => file.toString("latin1", at, at + 4);
	if (nameAt(0) !== "RIFF" || nameAt(8) !== "WEBP") return false;
	if (file.readUInt32LE(4) + 8 !== file.length) return false;

	let next = 12;
	/** Where the data of the chunk that comes next begins, if it has this name. */
	const take = (name: string): number | null => {
		if (next + 8 > file.length || nameAt(next) !== name) return null;
		const data = next + 8;
		const size = file.readUInt32LE(next + 4);
		next = data + size + (size % 2);
		return data;
	};
	const extended = take("VP8X");
	// Its one flag says there is transparency; the others, what is never stored.
	if (extended !== null && (next !== 30 || (file[extended] ?? 0) & ~0x10))
		return false;
	if (extended !== null) take("ALPH");
	const frame = take("VP8 ");
	if (frame === null || next !== file.length || frame + 10 > file.length)
		return false;

	// A key frame's start code, then each side in 14 bits.
	if (file.readUIntBE(frame + 3, 3) !== 0x9d012a) return false;
	const width = file.readUInt16LE(frame + 6) & 0x3fff;
	const height = file.readUInt16LE(frame + 8) & 0x3fff;
	if (width > ACCOUNT_ICON_SIZE || height > ACCOUNT_ICON_SIZE) return false;
	return (
		extended === null ||
		(file.readUIntLE(extended + 4, 3) + 1 === width &&
			file.readUIntLE(extended + 7, 3) + 1 === height)
	);
}

/**
 * An account's icon: the whole picture fits in a square (a logo is never
 * cropped) and keeps its transparent corners.
 */
export async function processAccountIcon(input: Buffer): Promise<Buffer> {
	assertValidImage(input);

	return reencode(() =>
		sharp(input)
			.rotate()
			.resize(ACCOUNT_ICON_SIZE, ACCOUNT_ICON_SIZE, {
				fit: "contain",
				background: { r: 0, g: 0, b: 0, alpha: 0 },
			})
			.webp({ quality: 85 })
			.toBuffer(),
	);
}

export async function processReceipt(input: Buffer): Promise<Buffer> {
	assertValidImage(input);

	return reencode(() =>
		sharp(input)
			.rotate()
			.resize(1200, undefined, { fit: "inside", withoutEnlargement: true })
			.webp({ quality: 85 })
			.toBuffer(),
	);
}
