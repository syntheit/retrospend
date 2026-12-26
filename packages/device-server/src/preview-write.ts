/**
 * What a write changes that is no route of the server's: a choice device-sync
 * keeps after a restore. It answers as the preview twin of a money route does,
 * with the same figures read before and after the write.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import {
	FIGURE_LEFT_IN_LIMITS,
	FIGURE_LEFT_TO_SPEND,
} from "@retrospend/domain/envelope/verdict";
import { diffSnapshots, type Snapshot } from "@retrospend/domain/figures/diff";
import type { Money } from "@retrospend/domain/money-minor";
import { db } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import {
	convertedIn,
	FigurePass,
	figures,
	readFiguresIn,
} from "~/server/figures/registry";
import {
	moneyOfText,
	toPreviewDto,
} from "~/server/services/api-v1/money-write";
import { EXPENSE_FIGURES } from "~/server/services/entry/expense.mutation";
import {
	FIGURE_BUDGET_HOLDS,
	FIGURE_HELD_FOR_OTHERS,
} from "~/server/services/envelope/figures";
import { findPersonalBook } from "~/server/services/envelope/inputs";
import { snapshot } from "~/server/services/envelope/movement-state";
import { INCOME_ROW_FIGURES } from "~/server/services/income/add.mutation";
import type { Prisma } from "~prisma";
import type { KeptChoiceDetail, Outcome } from "./types";

type Tx = Prisma.TransactionClient;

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

/** The figures that are the sum of the accounts, and of what the envelopes hold. */
const TOTALS = {
	accounts: ["accounts.balance", "netWorth"],
	envelopes: [FIGURE_LEFT_TO_SPEND, FIGURE_LEFT_IN_LIMITS, FIGURE_BUDGET_HOLDS],
};

/** One account or envelope. An envelope has what is left in it this month and in the next. */
interface Place {
	name: string;
	holds: Money[];
	/** The month of each that is not the current one. */
	months?: (number | undefined)[];
}
type Places = ReadonlyMap<string, Place>;

export interface Readings {
	figures: Snapshot;
	pass: FigurePass;
	/** The ones that are converted totals. */
	approx: ReadonlySet<string>;
	accounts: Places;
	envelopes: Places;
}

async function accountsOf(tx: Tx, userId: string): Promise<Places> {
	const rows = await tx.assetAccount.findMany({
		where: { userId },
		select: { id: true, name: true, balance: true, currency: true },
	});
	return new Map(
		rows.map(({ id, name, balance, currency }) => [
			id,
			{ name, holds: [moneyOfText(balance.toString(), currency)] },
		]),
	);
}

async function envelopesOf(tx: Tx, userId: string): Promise<Places> {
	if (!(await findPersonalBook(tx, userId))) return new Map();
	const { loaded, current, currency, left } = await snapshot(
		tx,
		userId,
		new Date(),
	);
	return new Map(
		loaded.row.envelopes.map(({ id, name }) => [
			id,
			{
				name,
				holds: [current, addMonths(current, 1)].map((month) => ({
					minor: left(id, month),
					currency,
				})),
				months: [undefined, addMonths(current, 1)],
			},
		]),
	);
}

export const readMoved = (userId: string): Promise<Readings> =>
	userTransaction(db, userId, async (tx) => {
		const pass = new FigurePass();
		const read = await readFiguresIn(tx, MOVED, { userId }, pass);
		const approx = await convertedIn(tx, MOVED, { userId }, pass);
		return {
			figures: read,
			pass,
			approx: new Set(approx),
			accounts: await accountsOf(tx, userId),
			envelopes: await envelopesOf(tx, userId),
		};
	});

/** Those that hold something else after the write: this month, or only in the next one. One that is not there holds nothing. */
function movedPlaces(before: Places, after: Places) {
	return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
		const [was, is] = [before.get(id), after.get(id)];
		const { name, holds, months } = (is ?? was) as Place;
		for (const [n, { currency }] of holds.entries()) {
			const none = { minor: 0, currency };
			const [a, b] = [was?.holds[n] ?? none, is?.holds[n] ?? none];
			if (a.minor !== b.minor || a.currency !== b.currency)
				return [{ id, name, month: months?.[n], before: a, after: b }];
		}
		return [];
	});
}

/** `read` takes a turn of its own each time: the write asks this package too, and turns do not nest. */
export async function previewWrite(
	read: () => Promise<Readings>,
	write: () => Promise<Outcome>,
): Promise<Outcome> {
	const before = await read();
	const written = await write();
	if (!written.ok) return written;
	const after = await read();
	const accounts = movedPlaces(before.accounts, after.accounts);
	const envelopes = movedPlaces(before.envelopes, after.envelopes);
	const { unchanged, ...diff } = diffSnapshots(before.figures, after.figures, {
		before: before.pass,
		after: after.pass,
	});
	// A total that stays while its parts move is no place that stays.
	const parted = [
		...(accounts.length > 0 ? TOTALS.accounts : []),
		...(envelopes.length > 0 ? TOTALS.envelopes : []),
	];
	// As the answers of a transfer and of a budget movement list them.
	const detail: KeptChoiceDetail = {
		kind: "sync.keep",
		result: {
			accounts: accounts.map(({ id, ...rest }) => ({ accountId: id, ...rest })),
			envelopes,
		},
	};
	return {
		ok: true,
		value: {
			detail,
			...toPreviewDto({
				...diff,
				unchanged: unchanged.filter(({ id }) => !parted.includes(id)),
				approx: [...new Set([...before.approx, ...after.approx])],
				value: null,
			}),
		},
	};
}
