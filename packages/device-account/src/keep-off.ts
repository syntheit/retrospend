// Keeps one plain expense that was set aside, while protection is off
// (device-sync, plain-expense.ts, says which ones that are). There are no rows on
// this phone to put it back into, so it is made as an ordinary call, by
// send-on.ts's own way of sending:
//
//   step                                             stopped right after it
//   1  read the expense as the server has it now     nothing happened
//   2  it says what the choice would make of it:     the same again
//      go on at 5, with nothing sent
//   3  send it, under the key of the choice          2, whatever became of it
//   4  of a new one, see that it is there            2
//   5  what waited for it learns the server's stamp  done again, the same
//   6  the choice goes from the list
//
// What waited is not sent with it: the sheet did not show that. It stays listed,
// and its own Try again works from here on.
//
// So no answer that is lost books anything twice: a new expense has the id of the
// lost one and an edit names the version it goes over, and before either is sent
// again the row says whether it was done. The choice only goes at 6, once the
// server's own row or answer said so.
import type { ActionLog, Aside } from "@retrospend/device-sync/action-log";
import { keepKeyOf } from "@retrospend/device-sync/action-log";
import {
	amountsOf,
	comesApart,
	createOf,
	type ExactNow,
	type ExpenseNow,
	isExactly,
	isKeptIn,
	isNewerIn,
	isPlainNow,
	lacksRate,
	type PlainExpense,
	plainExpenseOf,
	updateOf,
} from "@retrospend/device-sync/plain-expense";
import type { Outcome, Refusal } from "@retrospend/device-sync/types";

/** Makes a call. A refusal is answered; no answer rejects. */
type Send = (
	call: { route: readonly string[]; key?: string },
	input: unknown,
) => Promise<Outcome>;

export interface KeepOffParts {
	log: Pick<ActionLog, "asides" | "setAside" | "dropAside">;
	newName(): string;
	/** Reaches the server alone, once it said just now that the account is not protected. */
	server(): Promise<Send>;
	/** Puts other words for these in the changes that wait. */
	rename(words: ReadonlyMap<string, string>): Promise<void>;
}

type No = { ok: false; error: Refusal };
const no = (code: string, status = 409): No => ({
	ok: false,
	error: { code, status },
});

/** The app has words for these (its issueKinds.ts). Any other code is told as one that has none. */
const KEEP_WORDS: Readonly<Record<string, string>> = {
	// The category it is filed in, or the expense that was edited.
	not_found: "not_found",
	// Money of an expense that moved an account, for one.
	bad_request: "cannot_keep",
	validation_failed: "cannot_keep",
	expense_changed: "changed_since",
	id_taken: "changed_since",
	idempotency_key_reused: "changed_since",
	idempotency_replay_unavailable: "changed_since",
};
const UNDO_WORDS: Readonly<Record<string, string>> = {
	bad_request: "undo_not_valid",
	conflict: "changed_since",
	not_found: "changed_since",
};
const inWords = (
	{ error }: No,
	words: Readonly<Record<string, string>>,
): No => ({
	ok: false,
	error: { ...error, code: words[error.code] ?? error.code },
});

/** Refusals that an earlier try of this choice can be behind, or another phone's. */
const MAY_BE_THERE = new Set([
	"expense_changed",
	"id_taken",
	"idempotency_key_reused",
	"idempotency_replay_unavailable",
]);

/** How often the answer to a new expense may be one from before it was deleted. */
const OLD_ANSWERS = 5;

const NOTHING_MOVES = { changes: [], unchanged: [], unavailable: [] };

/** What there is to do about a choice, by the server's row now. */
type Step =
	/** `input`: that row as it is, for a dry run that says that nothing changes; null for one an update can't say. */
	| { is: "there"; now: ExactNow; zone: string; input: object | null }
	| { is: "missing"; zone: string; input: object }
	| { is: "changed"; zone: string; input: object };

class Refused extends Error {
	constructor(readonly answer: No) {
		super(answer.error.code);
	}
}

/** What the toast's Undo is given: the server's token, and the choice, which is listed again. */
interface Taken {
	undo: string;
	aside: Aside;
	/** What the changes that wait call this phone's version of the row, and the server's. */
	stamp?: Stamp;
}
type Stamp = [mine: string, theirs: string];
function takenIn(token: string): Taken | null {
	try {
		const { undo, aside, stamp } = JSON.parse(token) as Partial<Taken>;
		return typeof undo === "string" && Array.isArray(aside?.rows)
			? { undo, aside, ...(stamp && { stamp }) }
			: null;
	} catch {
		// Of a Keep in a protected account, or of nothing.
		return null;
	}
}

export function createKeepOff({ log, newName, server, rename }: KeepOffParts) {
	/** What a read answers; a refusal ends the whole. */
	async function read<T>(
		send: Send,
		route: string,
		input?: unknown,
	): Promise<T> {
		const answer = await send({ route: route.split(".") }, input);
		if (!answer.ok) throw new Refused(answer);
		return answer.value as T;
	}
	/** The expense as the server has it; null when there is none. */
	async function expenseNow(
		send: Send,
		id: string,
	): Promise<ExpenseNow | null> {
		const answer = await send({ route: ["expenses", "get"] }, { id });
		if (answer.ok) return answer.value as ExpenseNow;
		if (answer.error.code === "not_found") return null;
		throw new Refused(answer);
	}

	/**
	 * The amount of the server's row, to its last digit, or null when nobody can
	 * say it: the answer is rounded to the currency's smallest unit, and an update
	 * would store it like that. The search for the same expense compares exactly,
	 * and names the one it found: another one that looks alike says nothing here.
	 */
	async function amountNow(
		send: Send,
		expense: PlainExpense,
		now: ExpenseNow,
	): Promise<string | null> {
		const amounts = amountsOf(expense, now);
		if ("sure" in amounts) return amounts.sure;
		const { title, date } = now;
		const { currency } = now.amount;
		for (const amount of amounts.maybe) {
			const { expenseId } = await read<{ expenseId: string | null }>(
				send,
				"expenses.duplicates",
				{ title, amount, currency, date },
			);
			if (expenseId === expense.id) return amount;
		}
		return null;
	}

	async function stepOf(send: Send, expense: PlainExpense): Promise<Step> {
		const { homeCurrency: home, timeZone: zone } = await read<{
			homeCurrency: string;
			timeZone: string | null;
		}>(send, "settings.get");
		// An account that was protected has one: without it nobody here can say on
		// which day the server puts it.
		if (!zone) throw new Refused(no("cannot_keep"));
		if (lacksRate(expense, home)) throw new Refused(no("cannot_keep"));
		const account = { zone, home };
		const answered = await expenseNow(send, expense.id);
		if (!answered) {
			if (expense.change === "edited") throw new Refused(no("not_found"));
			return { is: "missing", zone, input: createOf(expense, account) };
		}
		const exact = await amountNow(send, expense, answered);
		const now: ExactNow = { ...answered, exact };
		if (isKeptIn(expense, now, zone)) {
			const same = { ...expense, columns: [] };
			const input =
				exact !== null && isPlainNow(now)
					? updateOf(same, now, exact, account)
					: null;
			return { is: "there", now, zone, input };
		}
		// Kept elsewhere and changed since, or never this one: it is not put over it.
		if (expense.change === "added" || isNewerIn(expense, now, zone))
			throw new Refused(no("changed_since"));
		if (!isPlainNow(now)) throw new Refused(no("cannot_keep"));
		if (comesApart(expense, now)) throw new Refused(no("changed_since"));
		if (exact === null) throw new Refused(no("cannot_keep"));
		return {
			is: "changed",
			zone,
			input: updateOf(expense, now, exact, account),
		};
	}

	/** Runs `work` for a listed choice that is a plain expense. */
	async function on(
		id: string,
		work: (send: Send, expense: PlainExpense, aside: Aside) => Promise<Outcome>,
	): Promise<Outcome> {
		const aside = log.asides().find((a) => a.id === id);
		if (!aside) return no("not_listed");
		const plain = plainExpenseOf(aside);
		if (!plain.ok) return no("cannot_keep");
		try {
			return await work(await server(), plain.expense, aside);
		} catch (error) {
			if (error instanceof Refused) return inWords(error.answer, KEEP_WORDS);
			throw error;
		}
	}

	/**
	 * The server has all of it: the choice goes. A change that waited was made over
	 * the row as this phone had it, so it names the server's version only where that
	 * says the same. Answers what it called them.
	 */
	async function settled(
		aside: Aside,
		expense: PlainExpense,
		now: ExactNow,
		zone: string,
	): Promise<Stamp | undefined> {
		const stamp: Stamp | undefined = isExactly(expense, now, zone)
			? [String(expense.mine.updatedAt), now.updatedAt]
			: undefined;
		// First: an app that stops in between does this again.
		if (stamp) await rename(new Map([stamp]));
		await log.dropAside(aside.id);
		return stamp;
	}

	return {
		preview: (id: string): Promise<Outcome> =>
			on(id, async (send, expense) => {
				const { is, input } = await stepOf(send, expense);
				if (input === null) return { ok: true, value: NOTHING_MOVES };
				const twin = is === "missing" ? "previewCreate" : "previewUpdate";
				return {
					ok: true,
					value: await read(send, `expenses.${twin}`, input),
				};
			}),

		keep: (id: string): Promise<Outcome> =>
			on(id, async (send, expense, aside) => {
				const step = await stepOf(send, expense);
				const { zone, input } = step;
				if (step.is === "there") {
					await settled(aside, expense, step.now, zone);
					return { ok: true, value: {} };
				}
				const isNew = step.is === "missing";
				const route = ["expenses", isNew ? "create" : "update"];
				for (let n = 1; n <= OLD_ANSWERS; n++) {
					const key = n === 1 ? keepKeyOf(id) : `${keepKeyOf(id)}:${n}`;
					const answer = await send({ route, key }, input);
					if (!answer.ok) {
						if (!MAY_BE_THERE.has(answer.error.code)) throw new Refused(answer);
						const again = await stepOf(send, expense);
						if (again.is !== "there") throw new Refused(answer);
						await settled(aside, expense, again.now, zone);
						return { ok: true, value: {} };
					}
					const { expense: made, undo } = answer.value as {
						expense: ExpenseNow;
						undo: string;
					};
					// The server repeats what it answered to a key for a day, also when the
					// expense was deleted since: then nothing was made now.
					const now = isNew ? await expenseNow(send, expense.id) : made;
					if (!now) continue;
					// It is the row this call wrote, unless somebody changed it since.
					const isOwn = now.updatedAt === made.updatedAt;
					const exact = isOwn ? (input as { amount: string }).amount : null;
					const stamp = await settled(aside, expense, { ...now, exact }, zone);
					const taken: Taken = { undo, aside, ...(stamp && { stamp }) };
					return { ok: true, value: { undo: JSON.stringify(taken) } };
				}
				return no("changed_since");
			}),

		/**
		 * Listed again first: an app that stops, or an answer that is lost, must not
		 * leave neither. Under a name of its own, as the key of the Keep before still
		 * answers as it did. What waits calls the row as this phone did again, for the
		 * next Keep to rename.
		 */
		async undo(token: string): Promise<Outcome> {
			const taken = takenIn(token);
			if (!taken) return no("undo_not_valid");
			const send = await server();
			const id = newName();
			const { stamp } = taken;
			await log.setAside({ ...taken.aside, id, undone: true });
			if (stamp) await rename(new Map([[stamp[1], stamp[0]]]));
			const answer = await send(
				{ route: ["expenses", "undo"], key: id },
				{ token: taken.undo },
			);
			if (answer.ok) return { ok: true, value: null };
			if (stamp) await rename(new Map([stamp]));
			await log.dropAside(id);
			return inWords(answer, UNDO_WORDS);
		},
	};
}
