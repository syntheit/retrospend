/**
 * Which budget movements a protected account's phone may keep after a server
 * was restored (packages/device-server/src/check-move.ts), and the check of
 * one that may.
 */
import {
	checkEnvelope,
	checkMonth,
	moveRow,
	Tracker,
} from "@retrospend/domain/envelope/movement";
import type { MoveInput } from "~/lib/schemas/envelope";
import type { Prisma, MovementKind as StoredKind } from "~prisma";
import { checkHandedBack, type Leaving } from "./movement.service";
import { lockedSnapshot } from "./movement-state";

type Tx = Prisma.TransactionClient;

/** A stored movement, as a phone that keeps it after a restore asks about it. */
export type KeptMovement = Leaving & {
	kind: StoredKind;
	batchId: string | null;
	revertsId: string | null;
};

/**
 * What becomes of each kind:
 * - `alone`: a person did it by itself, in one row that means the same on any
 *   budget. It is kept when it takes no more than its envelope holds now.
 * - `undo`: kept when the row it takes back is there and could be kept, or is a
 *   rule's.
 * - `rule`: an income rule's. The rules run again where it cannot be kept.
 * - `step`: one step of something bigger. The row does not say what else it
 *   needs, so nobody can tell whether it still fits: never kept.
 */
const KEPT: Record<StoredKind, "alone" | "undo" | "rule" | "step"> = {
	ASSIGN: "alone",
	SET: "alone",
	COVER: "alone",
	UNASSIGN: "alone",
	/** One with a batch is a step of an envelope edit. */
	MOVE: "alone",
	UNDO: "undo",
	RULE: "rule",
	PLAN_FUND: "step",
	PLAN_APPLY: "step",
	FIX_NEGATIVE: "step",
	RESET: "step",
	CARRY_OVERSPEND: "step",
	ARCHIVE: "step",
	MIGRATION: "step",
	AUTO_FILL: "step",
};
export const isStoredKind = (kind: string): kind is StoredKind =>
	Object.hasOwn(KEPT, kind);

type Sorted = Pick<KeptMovement, "kind" | "batchId">;
const sortOf = ({ kind, batchId }: Sorted) =>
	kind === "MOVE" && batchId ? "step" : KEPT[kind];

/** A movement that is never kept: the person makes the change again. */
export class NeverKept extends Error {
	override readonly name = "NeverKept";
}

/** Whether the app writes such a row again by itself: a rule's, and a month's own funding, which has a batch (a changed limit has none). */
export const isMadeAgain = ({ kind, batchId }: Sorted): boolean =>
	kind === "RULE" || (kind === "PLAN_FUND" && batchId !== null);

/**
 * Whether a movement could go in now; it throws the refusal and writes
 * nothing. An UNDO is not refused for an archived envelope, as `undo` does not
 * ask that either.
 */
export async function checkMove(
	tx: Tx,
	userId: string,
	row: KeptMovement,
	now: Date,
): Promise<void> {
	const sort = sortOf(row);
	if (sort === "step") throw new NeverKept();
	const s = await lockedSnapshot(tx, userId, now);
	if (sort === "undo") {
		const original = await tx.budgetMovement.findFirst({
			where: { id: row.revertsId ?? "", bookId: s.loaded.row.id },
			select: { kind: true, batchId: true },
		});
		if (!original || sortOf(original) === "step") throw new NeverKept();
	}
	checkMonth(row.month, s);
	const envelopes = s.envelopes.map((e) => ({
		...e,
		archived: e.archived && sort !== "undo",
	}));
	for (const id of [row.from, row.to])
		if (id) checkEnvelope(id, { ...s, envelopes });
	const t = new Tracker(s);
	if (sort === "undo") return checkHandedBack(t, row, s);
	const { kind, minor, month, from, to } = row;
	if (kind === "MOVE" || kind === "COVER" || kind === "UNASSIGN") {
		const input: MoveInput = {
			id: "",
			month,
			from,
			to,
			amountMinor: minor,
			kind,
		};
		moveRow(input, s);
	} else t.check(row);
}
