/**
 * The uploaded account pictures in a protection switch. At turn-on a picture is
 * a record of its own (SEALED_FILES.AccountPicture): its bytes are exported,
 * sealed and digested like a row, because the file is deleted. At turn-off it
 * comes back through the normal upload path: re-encoded, under a new path the
 * server makes. A path never leaves the server and is never taken from a client.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { db } from "~/server/db";
import {
	isStoredAccountIcon,
	processAccountIcon,
} from "~/server/image-processing";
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
 * Most pictures of one turn-off, so that one account's do not hold the turn of
 * everybody else's (turn-off.ts): each is at most what the server stores, so
 * their number bounds the work. A turn-on does not count them, and an account
 * with more that then can not turn protection off is accepted as a limit.
 */
export const MAX_PICTURES = 4000;

/**
 * Refuses (`rows_invalid`) a picture that is not as the server stores one, so no
 * other file reaches a decoder. Asked of every picture before it may wait, and
 * again before any is decoded.
 */
export function requireStoredPictures(images: Iterable<string>): void {
	for (const image of images)
		if (!isStoredAccountIcon(Buffer.from(image, "base64")))
			throw new ProtectionSwitchError("rows_invalid");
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
	if (images.size > MAX_PICTURES)
		throw new ProtectionSwitchError("rows_invalid");
	requireStoredPictures(images.values());
	for (const [accountId, image] of images) {
		try {
			files.push({
				store: "upload",
				path: newPicturePath(accountId),
				bytes: await processAccountIcon(Buffer.from(image, "base64")),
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
