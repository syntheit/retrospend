/**
 * What the account has to be rid of before protection can go on. The commit asks
 * under its locks, and GET /me/protection asks the same, so that a phone can say
 * it before the person's password changes. Nothing else may hold a list of its own.
 */
import type { ProtectionBlocker } from "@retrospend/api-contract";
import { db } from "~/server/db";
import type { Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";
import { requireReceiptRoom } from "./receipts";
import { type Owner, ownerOf } from "./records";
import { refuseWaitingImport } from "./waiting-import";

type Tx = Prisma.TransactionClient;
/** What it reads: a transaction of the commit, or the owner connection. */
type Reads = Pick<
	Tx,
	"budgetMember" | "importJob" | "protectionReceipt" | "$queryRaw"
>;

/**
 * A book with another member stays on the server, but it names the person's
 * categories, accounts and templates, and deleting those would take the
 * other member's links with them. No screen makes such a book today.
 */
async function refuseSharedBudget(tx: Reads, owner: Owner): Promise<void> {
	const shared = await tx.budgetMember.count({
		where: { userId: owner.userId, bookId: { notIn: [...owner.books] } },
	});
	if (shared > 0) throw new ProtectionSwitchError("shared_budget");
}

const CHECKS: Readonly<
	Record<ProtectionBlocker, (tx: Reads, owner: Owner) => Promise<void>>
> = {
	shared_budget: refuseSharedBudget,
	import_waiting: (tx, { userId }) => refuseWaitingImport(tx, userId),
	receipts_full: (tx, { userId }) => requireReceiptRoom(tx, userId),
};

/** For the commit, on the owner's role: throws the first thing in the way. */
export async function requireNothingInTheWay(
	tx: Reads,
	owner: Owner,
): Promise<void> {
	for (const check of Object.values(CHECKS)) await check(tx, owner);
}

/** All of it, for the person to read. On the owner connection: the app role may not ask whose a book is. */
export async function whatIsInTheWay(
	userId: string,
): Promise<ProtectionBlocker[]> {
	const owner = await ownerOf(db, userId);
	const found: ProtectionBlocker[] = [];
	for (const [name, check] of Object.entries(CHECKS))
		await check(db, owner).catch((error: unknown) => {
			if (!(error instanceof ProtectionSwitchError)) throw error;
			found.push(name as ProtectionBlocker);
		});
	return found;
}
