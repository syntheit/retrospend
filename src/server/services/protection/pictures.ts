/**
 * The uploaded account pictures in a protection switch. At turn-on a picture is
 * a record of its own (SEALED_FILES.AccountPicture): its bytes are exported,
 * sealed and digested like a row, because the file is deleted. At turn-off it
 * comes back through the normal upload path: re-encoded, under a new path the
 * server makes. A path never leaves the server and is never taken from a client.
 */
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { db } from "~/server/db";
import { processAccountIcon } from "~/server/image-processing";
import { uploadFile } from "~/server/storage";
import type { Prisma } from "~prisma";
import { newPicturePath, readPicture } from "../accounts/picture";
import { ProtectionSwitchError } from "./errors";
import {
	deletePendingFilesById,
	listPendingFiles,
	type PendingFile,
} from "./pending-files";

type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

/** How long an uploaded picture may wait for its turn-off to commit. */
const COMMIT_WAIT_MS = 60 * 60 * 1000;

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

/** The pictures of a turn-off, uploaded and waiting: by account id. */
export interface Uploaded {
	readonly paths: ReadonlyMap<string, { image: unknown; path: string }>;
	readonly pendingIds: readonly string[];
}

/** Uploads the staged pictures before the commit. Each path is listed for deletion first, so none outlives a turn-off that fails. */
export async function uploadPictures(
	records: readonly WireRecord[],
): Promise<Uploaded> {
	const files: (PendingFile & {
		accountId: string;
		image: unknown;
		bytes: Buffer;
	})[] = [];
	for (const { row } of records) {
		const accountId = String(row.accountId);
		try {
			files.push({
				store: "upload",
				path: newPicturePath(accountId),
				bytes: await processAccountIcon(
					Buffer.from(String(row.image), "base64"),
				),
				image: row.image,
				accountId,
			});
		} catch {
			// No picture, or an id that cannot name a file.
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
		paths: new Map(
			files.map(({ accountId, image, path }) => [accountId, { image, path }]),
		),
		pendingIds,
	};
}

/**
 * The account rows with the paths of their uploaded pictures, inside the commit.
 * Every row with a picture needs one, and every picture its row; the uploaded
 * ones must still be what is staged and still be listed (`stale`).
 */
export function placePictures(
	records: readonly WireRecord[],
	uploaded: Uploaded,
): WireRecord[] {
	const staged = records.filter((r) => r.table === "AccountPicture");
	const wanted = records.filter(
		(r) => r.table === "AssetAccount" && r.row.iconKind === "IMAGE",
	);
	const ids = new Set(staged.map((r) => r.row.accountId));
	if (
		ids.size !== wanted.length ||
		wanted.some((r) => !ids.has(r.row.id as string))
	)
		throw new ProtectionSwitchError("rows_invalid");
	if (
		staged.length !== uploaded.paths.size ||
		staged.some(
			({ row }) =>
				uploaded.paths.get(String(row.accountId))?.image !== row.image,
		)
	)
		throw new ProtectionSwitchError("stale");
	return records.map((r) =>
		r.table === "AssetAccount" && r.row.iconKind === "IMAGE"
			? {
					...r,
					row: {
						...r.row,
						iconValue: uploaded.paths.get(String(r.row.id))?.path ?? null,
					},
				}
			: r,
	);
}

/** The pictures are in use from this commit on: they leave the list, on the owner connection. */
export async function keepPictures(tx: Tx, uploaded: Uploaded): Promise<void> {
	const { count } = await tx.pendingFile.deleteMany({
		where: { id: { in: [...uploaded.pendingIds] } },
	});
	// The sweep took one: the commit came too late.
	if (count !== uploaded.pendingIds.length)
		throw new ProtectionSwitchError("stale");
}

/** After a turn-off that failed: the pictures it uploaded go again. */
export const dropPictures = (uploaded: Uploaded) =>
	deletePendingFilesById(uploaded.pendingIds);
