import { removeUserExports } from "~/server/export-storage";
import { deleteFile } from "~/server/storage";
import type { Prisma } from "~prisma";
import { deleteKeptPicture, deletePicture } from "./accounts/picture";
import { keptUndoFiles } from "./entry/undo-stash";

/** An uploaded account picture; no account when it is kept for the undo of a deleted one. */
export interface AccountPicture {
	accountId: string | null;
	path: string;
}

/** Every uploaded account picture of a person: the live ones and those held in an undo stash. */
export async function accountPictures(
	tx: Pick<Prisma.TransactionClient, "assetAccount" | "idempotencyKey">,
	userId: string,
): Promise<AccountPicture[]> {
	const accounts = await tx.assetAccount.findMany({
		where: { userId, iconKind: "IMAGE" },
		select: { id: true, iconValue: true },
	});
	const kept = await keptUndoFiles(tx, { userId });
	return [
		...accounts.flatMap(({ id, iconValue }) =>
			iconValue ? [{ accountId: id, path: iconValue }] : [],
		),
		...kept.map((path) => ({ accountId: null, path })),
	];
}

/**
 * Files a deleted account leaves in storage: its avatar, its account pictures, the screenshots it
 * sent with feedback and everything it exported. Idempotent, and a failure
 * only leaves a file behind; it never blocks the deletion.
 */
export async function removeUserFiles(
	userId: string,
	avatarPath: string | null,
	screenshotPaths: string[] = [],
	pictures: readonly AccountPicture[] = [],
): Promise<void> {
	if (avatarPath) await deleteFile(avatarPath).catch(() => {});
	for (const path of screenshotPaths) await deleteFile(path).catch(() => {});
	for (const { accountId, path } of pictures)
		await (accountId
			? deletePicture(accountId, path)
			: deleteKeptPicture(path)
		).catch(() => {});
	await removeUserExports(userId).catch(() => {});
}
