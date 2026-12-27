/**
 * What an edit of a shared expense does to everybody's shares: who is asked
 * again, and who sees that something changed.
 *
 * A person's own connection only reaches the shares row-level security lets it
 * write, and leaves the others out without a word: nobody would be asked about
 * a debt that changed. So every write here says how many rows it means, and
 * one that reaches fewer fails the whole edit (`everyShare`). So does one
 * beside somebody who takes themselves off in the same moment: nothing was
 * stored, and the edit sent again finds the people who are left.
 */
import { TransactionTimeoutError } from "~/server/db-tx";
import type { Prisma } from "~prisma";
import { resolveVerification } from "./auto-accept";
import { type KeptShare, keptShare } from "./kept-share";
import { type SplitRow, shareColumns } from "./transaction-columns";
import { type ParticipantRef, sameParticipant } from "./types";

type Tx = Prisma.TransactionClient;

/** Why an edit is `busy`: a write reached fewer shares than it means to. */
export class ShortShareWriteError extends Error {
	override readonly name = "ShortShareWriteError";
}

/**
 * Runs a write of shares that means exactly `expected` rows. Fewer is answered
 * as every write is that lost to somebody else's: `busy`, send it again. It
 * leaves a line, because one that never gets through is a missing right.
 */
export async function everyShare(
	write: Promise<{ count: number }>,
	expected: number,
): Promise<void> {
	const { count } = await write;
	if (count === expected) return;
	console.error(`[shares] a write reached ${count} of ${expected} shares`);
	throw new TransactionTimeoutError({
		cause: new ShortShareWriteError(`wrote ${count} of ${expected} shares`),
	});
}

interface Edit {
	transactionId: string;
	actor: ParticipantRef;
	/** The shares as they were read: all of them, whoever may write them. */
	shares: readonly (KeptShare & { id: string })[];
	/** Whether the project it is in after the edit accepts for people. */
	autoAccept: boolean;
}

/** Writes every share anew. A row there now wins over one an earlier edit removed (`removed`). */
export async function replaceShares(
	tx: Tx,
	edit: Edit,
	next: readonly SplitRow[],
	removed: readonly KeptShare[] = [],
): Promise<void> {
	const { transactionId, actor, shares, autoAccept } = edit;
	await everyShare(
		tx.splitParticipant.deleteMany({ where: { transactionId } }),
		shares.length,
	);
	await everyShare(
		tx.splitParticipant.createMany({
			data: next.map((p) => {
				const { status, verifiedAt } = resolveVerification(
					p,
					actor,
					autoAccept,
				);
				return {
					...keptShare([...shares, ...removed], p),
					transactionId,
					participantType: p.participantType,
					participantId: p.participantId,
					...shareColumns(p),
					shareUnits: p.shareUnits ?? null,
					verificationStatus: status,
					verifiedAt,
				};
			}),
		}),
		next.length,
	);
}

/**
 * Asks everybody but the editor again. When the project accepts for people they
 * accept again at once; a ghost always does (it can never answer).
 */
export async function askAgain(tx: Tx, edit: Edit): Promise<void> {
	const others = edit.shares.filter((s) => !sameParticipant(s, edit.actor));
	const accepts = (s: ParticipantRef) =>
		edit.autoAccept || s.participantType === "shadow";
	for (const isAccepted of [true, false]) {
		const ids = others
			.filter((s) => accepts(s) === isAccepted)
			.map((s) => s.id);
		if (ids.length === 0) continue;
		await everyShare(
			tx.splitParticipant.updateMany({
				where: { id: { in: ids } },
				data: {
					verificationStatus: isAccepted ? "AUTO_ACCEPTED" : "PENDING",
					verifiedAt: isAccepted ? new Date() : null,
					rejectionReason: null,
				},
			}),
			ids.length,
		);
	}
}

/** Everybody but the editor has a change they have not seen. */
export async function markUnseen(
	tx: Tx,
	edit: Pick<Edit, "transactionId" | "actor">,
	people: readonly ParticipantRef[],
): Promise<void> {
	const { participantType, participantId } = edit.actor;
	await everyShare(
		tx.splitParticipant.updateMany({
			where: {
				transactionId: edit.transactionId,
				NOT: { participantType, participantId },
			},
			data: { hasUnseenChanges: true },
		}),
		people.filter((p) => !sameParticipant(p, edit.actor)).length,
	);
}
