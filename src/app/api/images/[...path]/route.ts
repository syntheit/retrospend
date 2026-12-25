import { Readable } from "node:stream";
import { getFileStream } from "~/server/storage";

/**
 * This route is public, so it serves only the folders that hold pictures meant
 * to be seen: avatars, project images and account icons (the only uploadFile
 * callers). Anything else under the upload store, and anything that ever lands
 * there by mistake, is a 404.
 */
const PUBLIC_PREFIXES = ["avatars", "projects", "accounts"];

/** Of a path whose file never changes: its name has the time of the upload, so a new one is a new URL. */
const FOR_A_YEAR = { "Cache-Control": "public, max-age=31536000, immutable" };
/**
 * A picture of a person's own account is theirs, and turning Advanced protection
 * on deletes it: no shared cache keeps a copy, and a browser asks again after
 * five minutes. The ETag, which is the name, keeps that answer empty.
 */
const forItsOwner = (etag: string) => ({
	"Cache-Control": "private, max-age=300",
	ETag: etag,
});

/** Whether the browser has the file of this ETag. A proxy may have marked it weak. */
const hasIt = (request: Request, etag: string): boolean =>
	(request.headers.get("If-None-Match") ?? "")
		.split(",")
		.some((sent) => sent.trim().replace(/^W\//, "") === etag);

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ path: string[] }> },
) {
	const { path: pathSegments } = await params;
	const filePath = pathSegments.join("/");

	// Path validation - security-critical
	// Only allow: alphanumeric, hyphens, underscores, dots, forward slashes
	if (
		!filePath ||
		/[^a-zA-Z0-9\-_./]/.test(filePath) ||
		filePath.includes("..") ||
		filePath.startsWith("/") ||
		filePath.includes("//")
	) {
		return new Response("Not found", { status: 404 });
	}
	const folder = filePath.split("/")[0] ?? "";
	if (!PUBLIC_PREFIXES.includes(folder)) {
		return new Response("Not found", { status: 404 });
	}

	try {
		const nodeStream = (await getFileStream(filePath)) as Readable;
		const etag = folder === "accounts" ? `"${filePath}"` : null;
		const caching = etag ? forItsOwner(etag) : FOR_A_YEAR;
		if (etag && hasIt(request, etag)) {
			nodeStream.destroy();
			return new Response(null, { status: 304, headers: caching });
		}

		let contentType = "application/octet-stream";
		if (filePath.endsWith(".webp")) contentType = "image/webp";
		else if (filePath.endsWith(".jpg") || filePath.endsWith(".jpeg"))
			contentType = "image/jpeg";
		else if (filePath.endsWith(".png")) contentType = "image/png";

		const webStream = Readable.toWeb(nodeStream) as ReadableStream;

		return new Response(webStream, {
			headers: {
				"Content-Type": contentType,
				...caching,
			},
		});
	} catch {
		return new Response("Not found", { status: 404 });
	}
}
