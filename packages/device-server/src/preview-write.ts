/**
 * What a write changes that is no route of the server's: a choice device-sync
 * keeps after a restore. It answers as the preview twin of a money route does,
 * with the same figures read before and after the write.
 */
import { FIGURE_LEFT_IN_LIMITS } from "@retrospend/domain/envelope/verdict";
import { diffSnapshots, type Snapshot } from "@retrospend/domain/figures/diff";
import { db } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import {
	convertedIn,
	FigurePass,
	figures,
	readFiguresIn,
} from "~/server/figures/registry";
import { toPreviewDto } from "~/server/services/api-v1/money-write";
import { EXPENSE_FIGURES } from "~/server/services/entry/expense.mutation";
import {
	FIGURE_BUDGET_HOLDS,
	FIGURE_HELD_FOR_OTHERS,
} from "~/server/services/envelope/figures";
import { INCOME_ROW_FIGURES } from "~/server/services/income/add.mutation";
import type { Outcome } from "./types";

/** A choice may hold rows of any kind, so these are what any of the person's own writes moves. */
const MOVED = [
	...EXPENSE_FIGURES,
	...INCOME_ROW_FIGURES,
	"notTracked",
	FIGURE_LEFT_IN_LIMITS,
	FIGURE_BUDGET_HOLDS,
	FIGURE_HELD_FOR_OTHERS,
	"recurring.cost.out.month",
	"recurring.cost.in.month",
].map((id) => figures.get(id));

export interface Readings {
	figures: Snapshot;
	/** The ones that are converted totals. */
	approx: ReadonlySet<string>;
}

export const readMoved = (userId: string): Promise<Readings> =>
	userTransaction(db, userId, async (tx) => {
		const pass = new FigurePass();
		const read = await readFiguresIn(tx, MOVED, { userId }, pass);
		const approx = await convertedIn(tx, MOVED, { userId }, pass);
		return { figures: read, approx: new Set(approx) };
	});

/** `read` takes a turn of its own each time: the write asks this package too, and turns do not nest. */
export async function previewWrite(
	read: () => Promise<Readings>,
	write: () => Promise<Outcome>,
): Promise<Outcome> {
	const before = await read();
	const written = await write();
	if (!written.ok) return written;
	const after = await read();
	return {
		ok: true,
		value: toPreviewDto({
			...diffSnapshots(before.figures, after.figures),
			approx: [...new Set([...before.approx, ...after.approx])],
			value: null,
		}),
	};
}
