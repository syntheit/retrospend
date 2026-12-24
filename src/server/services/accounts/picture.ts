/**
 * The files of uploaded account pictures: the one owner of where a picture is
 * stored, whose it is, and its deletion. The path carries the account's id, so
 * a path that is not the account's own is found by reading it: a row that names
 * another file (a restored row, a bug) must never read or delete that file.
 */
import { randomUUID } from "node:crypto";
import { deleteFile, readUpload } from "~/server/storage";

/** An id that is safe inside a file name. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** `accounts/<account id>-<ms>-<8 hex>.webp`; pictures of the first weeks have no hex. */
const PICTURE =
	/^accounts\/([A-Za-z0-9_-]{1,64})-\d{10,}(?:-[0-9a-f]{8})?\.webp$/;

/** A new place for a picture of this account. Throws for an id no path may hold. */
export function newPicturePath(accountId: string): string {
	if (!ID.test(accountId))
		throw new Error("This account id cannot name a file");
	return `accounts/${accountId}-${Date.now()}-${randomUUID().slice(0, 8)}.webp`;
}

/** The account a stored picture belongs to, or null when the path is no picture. */
export const pictureAccountOf = (path: string): string | null =>
	PICTURE.exec(path)?.[1] ?? null;

export const isPictureOf = (accountId: string, path: string): boolean =>
	pictureAccountOf(path) === accountId;

/** The picture's bytes, or null when the path is not the account's own or the file is gone. */
export async function readPicture(
	accountId: string,
	path: string | null,
): Promise<Buffer | null> {
	if (!path || !isPictureOf(accountId, path)) return null;
	return readUpload(path);
}

/** Deletes a picture of this account. A path that is not its own is left alone and logged, without the path. */
export async function deletePicture(
	accountId: string,
	path: string,
): Promise<void> {
	if (!isPictureOf(accountId, path)) {
		console.warn("An account names a file that is not its picture: kept");
		return;
	}
	await deleteFile(path);
}

/** Deletes a picture kept for the undo of its account, which is gone: the path itself says it is one. */
export async function deleteKeptPicture(path: string): Promise<void> {
	const accountId = pictureAccountOf(path);
	if (accountId) await deletePicture(accountId, path);
}
