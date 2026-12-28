/**
 * What an edit of a shared expense does to everybody's shares: what each owes,
 * who is asked again, and who sees that something changed. Every change of a
 * split's shares goes through here.
 *
 * A share is the row of a person, and the category on it is that person's own,
 * set by them and by turning Advanced protection on and off while somebody else
 * edits the expense. So whoever stays keeps their row, and only what the edit
 * decides is written to it: a row deleted and written anew takes along the
 * category as it was read before, and undoes what its person did meanwhile.
 *
 * A person's own connection only reaches the shares row-level security lets it
 * write, and leaves the others out without a word: nobody would be asked about
 * a debt that changed. So every write here says how many rows it means, and
 * one that reaches fewer fails the whole edit (`everyShare`). So does one
 * beside somebody who takes themselves off in the same moment: nothing was
 * stored, and the edit sent again finds the people who are left.
 */
import { TransactionTimeoutError } from "~/server/db-tx";
import type { Prisma, SplitParticipant } from "~prisma";
import { withLiveCategories } from "../category/existing";
import { resolveVerification } from "./auto-accept";
import { type SplitRow, shareColumns } from "./transaction-columns";
import { type ParticipantRef, sameParticipant } from "./types";

type Tx = Prisma.TransactionClient;

/** What of a share is the person's own: the row's id, which their phone's sealed link names, and its category. */
export type KeptShare = Pick<
	SplitParticipant,
	"participantType" | "participantId" | "id" | "categoryId" | "categorySource"
>;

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
	shares: readonly KeptShare[];
	/** Whether the project it is in after the edit accepts for people. */
	autoAccept: boolean;
}

/** The columns an edit decides, every one named, so that none keeps an old value unseen. */
function termsOf(share: SplitRow, { actor, autoAccept }: Edit) {
	const { status, verifiedAt } = resolveVerification(share, actor, autoAccept);
	return {
		...shareColumns(share),
		shareUnits: share.shareUnits ?? null,
		verificationStatus: status,
		verifiedAt: verifiedAt ?? null,
		rejectionReason: null,
		// `markUnseen` tells everybody but the editor.
		hasUnseenChanges: false,
	};
}

const refOf = ({ participantType, participantId }: ParticipantRef) => ({
	participantType,
	participantId,
});

/**
 * Leaves exactly `next` on the expense. Someone who is not on it now gets the
 * row again that an earlier edit removed (`removed`), with its category if
 * that still exists.
 */
export async function replaceShares(
	tx: Tx,
	edit: Edit,
	next: readonly SplitRow[],
	removed: readonly KeptShare[] = [],
): Promise<void> {
	const { transactionId, shares } = edit;
	const rowOf = (p: ParticipantRef) =>
		shares.find((s) => sameParticipant(s, p));
	const staying = next.flatMap((p) => {
		const row = rowOf(p);
		return row ? [{ person: refOf(row), terms: termsOf(p, edit) }] : [];
	});
	const coming = next.filter((p) => !rowOf(p));
	// Asked before a row is written: the categories it names are held.
	const own = await withLiveCategories(
		tx,
		removed.filter((r) => coming.some((p) => sameParticipant(p, r))),
	);

	await everyShare(
		tx.splitParticipant.deleteMany({
			where: { transactionId, NOT: { OR: next.map(refOf) } },
		}),
		shares.length - staying.length,
	);
	// An equal split has one or two amounts, so one statement serves many people.
	const alike = new Map<string, typeof staying>();
	for (const share of staying) {
		const key = JSON.stringify(share.terms);
		alike.set(key, [...(alike.get(key) ?? []), share]);
	}
	for (const group of alike.values())
		await everyShare(
			tx.splitParticipant.updateMany({
				where: { transactionId, OR: group.map((s) => s.person) },
				data: group[0]?.terms ?? {},
			}),
			group.length,
		);
	if (coming.length === 0) return;
	await everyShare(
		tx.splitParticipant.createMany({
			data: coming.map((p) => {
				const was = own.find((o) => sameParticipant(o, p));
				return {
					...(was && {
						id: was.id,
						categoryId: was.categoryId,
						categorySource: was.categorySource,
					}),
					transactionId,
					...refOf(p),
					...termsOf(p, edit),
				};
			}),
		}),
		coming.length,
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
