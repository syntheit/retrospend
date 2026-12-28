/**
 * The receipts of turning protection off, for the person's other phones
 * (20261224200000_protection_restore). A phone that saw the account protected
 * cannot take a server's word that protection is off: the server may be a restored
 * backup, or lie. So the phone that turns it off leaves a tag only the
 * secret of that protection period makes, over the vault head its rows came
 * from, and a text it sealed for the others (`knows`), which is never logged.
 * The server stores them with the change of state and shows every one, always. What it cannot do is check the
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
	tx: Pick<Tx, "protectionReceipt">,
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

/** The contract took the text in the one form that decodes; anything else is a bug, and its error must not carry the text. */
function bytes(text: string): Uint8Array<ArrayBuffer> {
	const decoded = fromBase64Url(text);
	if (!decoded) throw new Error("A receipt field is not base64url");
	return new Uint8Array(decoded);
}

/** Stores the receipt, on the owner connection, in the transaction that changes the state. */
export async function storeReceipt(
	tx: Tx,
	userId: string,
	{ head, tag, knows }: ProtectionReceipt,
): Promise<void> {
	await requireReceiptRoom(tx, userId);
	await tx.protectionReceipt.create({
		data: { userId, head: BigInt(head), tag: bytes(tag), knows: bytes(knows) },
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
			select: { head: true, tag: true, knows: true, createdAt: true },
		}),
	);
	return {
		state: user.protectionState,
		receipts: receipts.map((r) => ({
			head: Number(r.head),
			tag: toBase64Url(r.tag),
			knows: toBase64Url(r.knows),
			createdAt: r.createdAt.toISOString(),
		})),
	};
}
