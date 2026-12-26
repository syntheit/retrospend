/**
 * The uploaded account pictures in a protection switch. At turn-on a picture is
 * a record of its own (SEALED_FILES.AccountPicture): its bytes are exported,
 * sealed and digested like a row, because the file is deleted. At turn-off it
 * comes back through the normal upload path: re-encoded, under a new path the
 * server makes. A path never leaves the server and is never taken from a client.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { db } from "~/server/db";
import { picturePixels, processAccountIcon } from "~/server/image-processing";
import { uploadFile } from "~/server/storage";
import type { Prisma } from "~prisma";
import { newPicturePath, readPicture } from "../accounts/picture";
import { ProtectionSwitchError } from "./errors";
import {
	deletePendingFilesById,
	keepPendingFiles,
	listPendingFiles,
	type PendingFile,
} from "./pending-files";

type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

/** How long an uploaded picture may wait for its turn-off to commit. */
const COMMIT_WAIT_MS = 60 * 60 * 1000;

/**
 * Most pixels of one picture, and of all pictures of one turn-off together, so
 * that one account's pictures do not hold the turn of everybody else's
 * (turn-off.ts). Every picture the server stored, and so every one it exported,
 * is 256 by 256 (`processAccountIcon`).
 *
 * A total and not a count of pictures: nothing limits how many a turn-on seals,
 * and a count would leave whoever has more never able to turn protection off.
 */
export const MAX_PICTURE_PIXELS = 2048 * 2048;
export const MAX_TURN_OFF_PIXELS = 256_000_000;
/** What a smaller picture counts for: each is made into 256 by 256, so tiny ones are not free. */
const LEAST_PIXELS = 256 * 256;

const bytesOf = (image: string) => Buffer.from(image, "base64");

/** Refuses (`rows_invalid`) a picture too large to decode, from its header. Asked of every picture before it may wait. */
export async function requirePicturesFit(
	records: Iterable<WireRecord>,
): Promise<void> {
	for (const { table, row } of records) {
		if (table !== "AccountPicture") continue;
		if ((await picturePixels(bytesOf(String(row.image)))) > MAX_PICTURE_PIXELS)
			throw new ProtectionSwitchError("rows_invalid");
	}
}

/** Refuses (`rows_invalid`) more pixels than one turn-off may decode, from the headers. */
async function requireTurnOffPixels(images: Iterable<string>): Promise<void> {
	let total = 0;
	for (const image of images) {
		total += Math.max(await picturePixels(bytesOf(image)), LEAST_PIXELS);
		if (total > MAX_TURN_OFF_PIXELS)
			throw new ProtectionSwitchError("rows_invalid");
	}
}

/** The pictures of the person's accounts, in account order. */
export async function readPictures(
	tx: Tx,
	userId: string,
	after?: string,
): Promise<Row[]> {
	const accounts = await tx.assetAccount.findMany({
		where: {
			userId,
			iconKind: "IMAGE",
			...(after !== undefined && { id: { gt: after } }),
		},
		orderBy: { id: "asc" },
		select: { id: true, iconValue: true },
	});
	const rows: Row[] = [];
	for (const { id, iconValue } of accounts) {
		const image = await readPicture(id, iconValue);
		if (image) rows.push({ accountId: id, image: image.toString("base64") });
	}
	return rows;
}

/**
 * An account row as it is sealed: a picture says only that there is one, since
 * its path is the server's. One whose file is gone, or is not the account's
 * own, has no icon.
 */
export async function withoutPicturePath(row: Row): Promise<Row> {
	if (row.iconKind !== "IMAGE") return row;
	const image = await readPicture(row.id as string, row.iconValue as string);
	return { ...row, iconKind: image ? "IMAGE" : null, iconValue: null };
}

/** The pictures of a turn-off, uploaded and waiting: where each account's is. */
export interface Uploaded {
	readonly paths: ReadonlyMap<string, string>;
	readonly pendingIds: readonly string[];
}

/**
 * The staged pictures by account, or `rows_invalid`: every account that shows a
 * picture needs one and every picture an account that shows it. Asked before a
 * single one is decoded, so nobody has the server decode pictures no account wants.
 */
function picturesByAccount(
	records: readonly WireRecord[],
): ReadonlyMap<string, string> {
	const images = new Map(
		records
			.filter((r) => r.table === "AccountPicture")
			.map(({ row }) => [String(row.accountId), String(row.image)]),
	);
	const wanted = records.filter(showsPicture);
	if (
		images.size !== wanted.length ||
		wanted.some((r) => !images.has(String(r.row.id)))
	)
		throw new ProtectionSwitchError("rows_invalid");
	return images;
}

const showsPicture = (r: WireRecord) =>
	r.table === "AssetAccount" && r.row.iconKind === "IMAGE";

/** Uploads the staged pictures before the commit. Each path is listed for deletion first, so none outlives a turn-off that fails. */
export async function uploadPictures(
	records: readonly WireRecord[],
): Promise<Uploaded> {
	const files: (PendingFile & { accountId: string; bytes: Buffer })[] = [];
	const images = picturesByAccount(records);
	// All of them, before the first is decoded.
	await requireTurnOffPixels(images.values());
	for (const [accountId, image] of images) {
		try {
			files.push({
				store: "upload",
				path: newPicturePath(accountId),
				bytes: await processAccountIcon(Buffer.from(image, "base64"), {
					maxPixels: MAX_PICTURE_PIXELS,
				}),
				accountId,
			});
		} catch {
			// No picture, one too large, or an id that cannot name a file.
			throw new ProtectionSwitchError("rows_invalid");
		}
	}
	const pendingIds = await listPendingFiles(
		db,
		files,
		new Date(Date.now() + COMMIT_WAIT_MS),
	);
	for (const { path, bytes } of files)
		await uploadFile(path, bytes, "image/webp");
	return {
		paths: new Map(files.map(({ accountId, path }) => [accountId, path])),
		pendingIds,
	};
}

/** The account rows with the paths of their uploaded pictures. */
export const placePictures = (
	records: readonly WireRecord[],
	uploaded: Uploaded,
): WireRecord[] =>
	records.map((r) =>
		showsPicture(r)
			? {
					...r,
					row: {
						...r.row,
						iconValue: uploaded.paths.get(String(r.row.id)) ?? null,
					},
				}
			: r,
	);

/** The pictures are in use from this commit on: they leave the list, on the owner connection. */
export async function keepPictures(tx: Tx, uploaded: Uploaded): Promise<void> {
	// The sweep took one: the commit came too late.
	if (!(await keepPendingFiles(tx, uploaded.pendingIds)))
		throw new ProtectionSwitchError("stale");
}

/** After a turn-off that failed: the pictures it uploaded go again. */
export const dropPictures = (uploaded: Uploaded) =>
	deletePendingFilesById(uploaded.pendingIds);
