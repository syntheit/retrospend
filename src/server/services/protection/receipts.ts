/**
 * The receipts of turning protection off, for the person's other phones
 * (20261224200000_protection_restore). A phone that saw the account protected
 * cannot take a server's word that protection is off: the server may be a restored
 * backup, or lie. So the phone that turns it off leaves a tag only the account's
 * key makes, over the vault head its rows came from. The server stores it with
 * the change of state and shows every one, always. What it cannot do is check the
 * tag, or that the rows are those of the vault: see `commitOff`.
 */
import {
	PROTECTION_MAX_RECEIPTS,
	type ProtectionReceipt,
	type ProtectionStateDto,
	type VaultHead,
} from "@retrospend/api-contract";
import { fromBase64Url, toBase64Url } from "@retrospend/crypto";
import { db, type db as globalDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import type { Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";

type Tx = Prisma.TransactionClient;

/** Asked when turning on as well, so nobody is left protected with no way back. */
export async function requireReceiptRoom(
	tx: Tx,
	userId: string,
): Promise<void> {
	const kept = await tx.protectionReceipt.count({ where: { userId } });
	if (kept >= PROTECTION_MAX_RECEIPTS)
		throw new ProtectionSwitchError("receipts_full");
}

/** Refuses a receipt for another head than the commit was compared with. */
export function requireReceiptFor(
	head: VaultHead,
	receipt: ProtectionReceipt,
): void {
	if (receipt.head !== head.version)
		throw new ProtectionSwitchError("receipt_mismatch");
}

/** Stores the receipt, on the owner connection, in the transaction that changes the state. */
export async function storeReceipt(
	tx: Tx,
	userId: string,
	{ head, tag }: ProtectionReceipt,
): Promise<void> {
	const bytes = fromBase64Url(tag);
	if (!bytes) throw new ProtectionSwitchError("receipt_mismatch");
	await requireReceiptRoom(tx, userId);
	await tx.protectionReceipt.create({
		data: { userId, head: BigInt(head), tag: new Uint8Array(bytes) },
		select: { id: true },
	});
}

/** The state and every receipt, newest first. The state is read on the owner connection: the app role may not. */
export async function readProtectionState(
	userDb: typeof globalDb,
	userId: string,
): Promise<ProtectionStateDto> {
	const user = await db.user.findUniqueOrThrow({
		where: { id: userId },
		select: { protectionState: true },
	});
	// Read after the state, so OFF is never answered without the receipt that came
	// with it. Row-level security shows the person's own and no other.
	const receipts = await userTransaction(userDb, userId, (tx) =>
		tx.protectionReceipt.findMany({
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			select: { head: true, tag: true, createdAt: true },
		}),
	);
	return {
		state: user.protectionState,
		receipts: receipts.map((r) => ({
			head: Number(r.head),
			tag: toBase64Url(r.tag),
			createdAt: r.createdAt.toISOString(),
		})),
	};
}
