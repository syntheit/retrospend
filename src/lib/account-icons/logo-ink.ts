import { contrast, over, type Rgba } from "@retrospend/tokens/color";
import tokens from "@retrospend/tokens/tokens.json";
import sharp from "sharp";

/**
 * Whether a logo's ink vanishes on the tile it is drawn on, for the
 * generator and the test that holds logos.json to it. A logo is drawn in a
 * `bg-raised` tile, so the two tiles are the theme's raised color from the
 * design tokens. The ink is every pixel at least half opaque; it "vanishes"
 * in a theme when more than 55% of it, by area, has under 1.6:1 contrast with
 * the tile (55% keeps a logo whose interior detail only half vanishes from
 * becoming a blob). A logo with an opaque backdrop (one dominant color
 * filling most of the picture) is drawn as it is: a silhouette of it would
 * be a solid block.
 */
const fromHex = (hex: string): Rgba => ({
	r: Number.parseInt(hex.slice(1, 3), 16) / 255,
	g: Number.parseInt(hex.slice(3, 5), 16) / 255,
	b: Number.parseInt(hex.slice(5, 7), 16) / 255,
	a: 1,
});
const TILE = {
	light: fromHex(tokens.light["color.raised"]),
	dark: fromHex(tokens.dark["color.raised"]),
};
const SIZE = 256;
const MIN_CONTRAST = 1.6;
const VANISHES_ABOVE = 0.55;

export type Ink = { darkInk: boolean; lightInk: boolean };

/** The root tag with its own size dropped, so the viewBox alone decides it. */
function sized(svg: string, width: number, height: number): string {
	const root = /<svg\b[^>]*>/.exec(svg)?.[0] ?? "";
	const bare = root.replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*')/g, "");
	return svg.replace(
		root,
		bare.replace(/<svg\b/, `<svg width="${width}" height="${height}"`),
	);
}

/** The picture as RGBA pixels, at most 256 on a side: an SVG by its viewBox, a PNG as it is. */
async function pixels(input: string | Buffer) {
	if (typeof input !== "string")
		return sharp(input)
			.resize(SIZE, SIZE, {
				fit: "contain",
				background: { r: 0, g: 0, b: 0, alpha: 0 },
			})
			.ensureAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
	const root = /<svg\b[^>]*>/.exec(input)?.[0] ?? "";
	const box = /\sviewBox\s*=\s*["']([^"']+)["']/.exec(root)?.[1];
	const [, , w, h] = (box ?? "")
		.trim()
		.split(/[\s,]+/)
		.map(Number);
	if (!w || !h) throw new Error("the logo has no usable viewBox");
	const scale = SIZE / Math.max(w, h);
	const width = Math.max(1, Math.round(w * scale));
	const height = Math.max(1, Math.round(h * scale));
	return sharp(Buffer.from(sized(input, width, height)), { density: 72 })
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
}

/** Whether the ink vanishes on each theme's tile. Takes an SVG's text or a PNG's bytes. */
export async function inkOf(input: string | Buffer): Promise<Ink> {
	const { data, info } = await pixels(input);
	const { width, height } = info;

	let area = 0;
	let darkHits = 0;
	let lightHits = 0;
	const buckets = new Map<number, number>();
	for (let i = 0; i < width * height; i++) {
		const a = (data[i * 4 + 3] as number) / 255;
		if (a < 0.5) continue;
		area++;
		const ink = {
			r: (data[i * 4] as number) / 255,
			g: (data[i * 4 + 1] as number) / 255,
			b: (data[i * 4 + 2] as number) / 255,
			a,
		};
		if (contrast(over(ink, TILE.dark), TILE.dark) < MIN_CONTRAST) darkHits++;
		if (contrast(over(ink, TILE.light), TILE.light) < MIN_CONTRAST) lightHits++;
		const key =
			((data[i * 4] as number) >> 4) * 256 +
			(((data[i * 4 + 1] as number) >> 4) << 4) +
			((data[i * 4 + 2] as number) >> 4);
		buckets.set(key, (buckets.get(key) ?? 0) + 1);
	}
	if (area === 0) throw new Error("the logo draws nothing");
	const [first = 0, second = 0] = [...buckets.values()].sort((a, b) => b - a);
	const backdrop =
		first / area > 0.5 && second / area > 0.03 && area / (width * height) > 0.6;
	return {
		darkInk: !backdrop && darkHits / area > VANISHES_ABOVE,
		lightInk: !backdrop && lightHits / area > VANISHES_ABOVE,
	};
}
