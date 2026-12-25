/**
 * The checks of a budget movement that a protected account's phone keeps after
 * a server was restored (packages/device-server/src/check-move.ts): the one
 * place that sorts the kinds. The rules themselves are the domain's and those
 * of the services that write each kind.
 */
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	checkEnvelope,
	checkMonth,
	moveRow,
	Tracker,
} from "@retrospend/domain/envelope/movement";
import type { MoveInput } from "~/lib/schemas/envelope";
import type { Prisma, MovementKind as StoredKind } from "~prisma";
import { checkCarry } from "./carry-cap";
import { checkHandedBack, type Leaving } from "./movement.service";
import { lockedSnapshot, type Snapshot } from "./movement-state";

type Tx = Prisma.TransactionClient;

/** A stored movement, as a phone that keeps it after a restore asks about it. */
export type KeptMovement = Leaving & {
	kind: StoredKind;
	batchId: string | null;
};

/** The month has funding already, so what the phone lost of it was made again. */
class FundedAlready extends EnvelopeError {
	constructor() {
		super("INVALID", "that month has its funding");
	}
}

/** What is asked of a kept movement, over the book as it is now. */
interface Asked {
	tx: Tx;
	s: Snapshot;
	t: Tracker;
	row: KeptMovement;
}
const tooMuch = (message: string) => new EnvelopeError("INVALID", message);

/** The caps that hold a movement to what its source has now. */
const HELD = {
	/** No more than the envelope it leaves holds. The normal case: a kind that only adds never asks. */
	held: ({ t, row }: Asked) => t.check(row),
	/** What `move` itself checks. */
	move({ s, row: { kind, minor, ...ends } }: Asked) {
		const input = { ...ends, id: "", amountMinor: minor };
		moveRow({ ...input, kind: kind as MoveInput["kind"] }, s);
	},
	/**
	 * `applyWhatIf`: real money only, out of To assign too. The moves of one What
	 * if share their time, so their order is gone: a step that lives on what an
	 * earlier one brought may be refused.
	 */
	whatIf({ s, t, row }: Asked) {
		t.check(row);
		if (!row.from && row.minor > Math.max(0, s.toAssign))
			throw tooMuch("that is more than Not planned yet holds");
	},
	/** `fixNegative`: also no more than To assign is short. */
	shortage({ s, t, row }: Asked) {
		t.check(row);
		if (row.minor > Math.max(0, -s.toAssign))
			throw tooMuch("To assign is not that short");
	},
	/** `resetEnvelopes`: takes what is left, and gives what is missing. */
	reset({ s, t, row }: Asked) {
		t.check(row);
		if (row.to && row.minor > Math.max(0, -s.left(row.to, row.month)))
			throw tooMuch("nothing is missing there");
	},
};

/** The caps of a kind whose own write may take an envelope below zero. */
const BELOW = {
	/** `move`, except for the rows with a batch: `createEnvelope` and `updateEnvelope` write those, and no other write does. */
	moveOrEdit(asked: Asked) {
		if (!asked.row.batchId) HELD.move(asked);
	},
	/** Only what a later month hands back. */
	handedBack: ({ s, t, row }: Asked) => checkHandedBack(t, row, s),
	/** What `carryOverspend` checks. */
	async overspent({ tx, s, row }: Asked) {
		if (row.from)
			await checkCarry(tx, s, { envelopeId: row.from, amountMinor: row.minor });
	},
	/** With a batch it is a month's own funding, which the app makes once. Rows of one batch do not refuse each other. */
	async funding({ tx, s, row }: Asked) {
		if (!row.batchId) return;
		const funding = await tx.budgetMovement.findMany({
			where: { bookId: s.loaded.row.id, month: row.month, kind: "PLAN_FUND" },
			select: { batchId: true },
		});
		if (funding.some((f) => f.batchId && f.batchId !== row.batchId))
			throw new FundedAlready();
	},
};

/**
 * What each kind of movement is held to when it is kept. It takes no more than
 * its source holds now; a kind goes below that only where its own write does,
 * and says why. What cannot be told is refused: a refused choice stays listed
 * and loses nothing, while one that goes in wrongly changes the budget.
 */
const KEPT: Record<
	StoredKind,
	{ cap: keyof typeof HELD } | { cap: keyof typeof BELOW; why: string }
> = {
	ASSIGN: { cap: "held" },
	RULE: { cap: "held" },
	ARCHIVE: { cap: "held" },
	// Nothing writes these two.
	AUTO_FILL: { cap: "held" },
	MIGRATION: { cap: "held" },
	COVER: { cap: "move" },
	UNASSIGN: { cap: "move" },
	PLAN_APPLY: { cap: "whatIf" },
	FIX_NEGATIVE: { cap: "shortage" },
	RESET: { cap: "reset" },
	MOVE: {
		cap: "moveOrEdit",
		why: "An envelope edit moves the money of spending that moved with its category, spent or not (neutralRows). It comes in one choice with the edit",
	},
	SET: { cap: "handedBack", why: "An amount may be set below what is spent" },
	UNDO: {
		cap: "handedBack",
		why: "It takes back what was given, spent or not",
	},
	CARRY_OVERSPEND: {
		cap: "overspent",
		why: "It charges this month for last month's overspend, and may overspend it too",
	},
	PLAN_FUND: {
		cap: "funding",
		why: "A limit may go below what is spent; a month's own funding only adds",
	},
};
export const isStoredKind = (kind: string): kind is StoredKind =>
	Object.hasOwn(KEPT, kind);

/** Whether the app makes the refused row again by itself, so nothing the person did is lost without it. */
export const isMadeAgain = (kind: StoredKind, refusal: unknown): boolean =>
	kind === "RULE" || refusal instanceof FundedAlready;

/**
 * Whether a movement could go in now, by the checks of the write that makes
 * its kind (KEPT); it throws the refusal and writes nothing. Every
 * kind is refused in a closed month and for an envelope that is gone, and every
 * kind but UNDO for one that is archived: `undo` does not ask that either.
 */
export async function checkMove(
	tx: Tx,
	userId: string,
	row: KeptMovement,
	now: Date,
): Promise<void> {
	const s = await lockedSnapshot(tx, userId, now);
	checkMonth(row.month, s);
	const envelopes = s.envelopes.map((e) => ({
		...e,
		archived: e.archived && row.kind !== "UNDO",
	}));
	for (const id of [row.from, row.to])
		if (id) checkEnvelope(id, { ...s, envelopes });
	const caps = { ...HELD, ...BELOW };
	await caps[KEPT[row.kind].cap]({ tx, s, t: new Tracker(s), row });
}
