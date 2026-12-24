// Runs one stored action on whatever the rows are now: an edit is fitted to
// them, an undo gets the token of its action's newest run.
import { isRecordModel } from "@retrospend/api-contract/protection-inventory";
import { canonicalJson, rowPrint } from "@retrospend/crypto";
import type { ActionLog, Entry } from "./action-log";
import { editOf, fieldsNow, rebase } from "./edits";
import type { Payload } from "./records";
import type { Rows } from "./rows";
import type { Clash, Host, Outcome, RowChange } from "./types";

export const refuse = (code: string, status: number): Outcome => ({
	ok: false,
	error: { code, status },
});

/** Rows many actions move at once. A handler's own checks guard them in an undo. */
const MOVED_TOGETHER = new Set([
	"AssetAccount",
	"AssetSnapshot",
	"BudgetBook",
	"MonthClose",
]);

/** A handler broke off instead of answering. The step it was in starts over on a new database, or is refused. */
export class BrokenRun extends Error {
	override readonly name = "BrokenRun";
	/** `action`: the stored action it was running, if any. */
	constructor(readonly action?: string) {
		super("A handler broke off");
	}
}

export interface Ran {
	outcome: Outcome;
	changes: RowChange[];
	clashes: Clash[];
}
/** What the actions run so far on these rows came to, by key. */
export type Pass = ReadonlyMap<string, Outcome>;

export function createRunner(
	host: Host,
	rows: Rows,
	log: ActionLog,
	userId: () => string,
) {
	const p = host.crypto;
	/** Actions whose handler broke off: refused from then on, so one of them cannot stop the rest. */
	const broken = new Set<string>();

	async function handle(
		call: {
			route: readonly string[];
			input: unknown;
			at: string;
			seed: string;
		},
		timeZone: string,
		key?: string,
	): Promise<Outcome> {
		const full = { ...call, userId: userId(), timeZone };
		try {
			return await host.handlers.run(rows.db(), full);
		} catch (error) {
			host.warn(
				"A handler failed",
				`${call.route.join(".")} ${(error as Error | null)?.name}`,
			);
			rows.giveUp();
			if (key) broken.add(key);
			throw new BrokenRun(key);
		}
	}

	/** A print of each row an undo changes, as it was before. */
	const prints = (changes: readonly RowChange[]) =>
		Object.fromEntries(
			changes
				.filter((c) => isRecordModel(c.table) && !MOVED_TOGETHER.has(c.table))
				.map((c): [string, string] => [
					`${c.table}:${c.id}`,
					c.before ? rowPrint(p, [], c.before as Payload) : "",
				]),
		);

	/** What the undone action came to last: it may have run again since the person got its token. */
	const targetOf = (undoes: NonNullable<Entry["undoes"]>, pass: Pass) => {
		const entry = log.entries.get(undoes.key);
		return pass.get(undoes.key) ?? entry?.sentOutcome ?? entry?.outcome;
	};
	function withNewestToken(
		input: unknown,
		undoes: Entry["undoes"],
		pass: Pass,
	): unknown {
		const target = undoes && targetOf(undoes, pass);
		const value = target?.ok ? (target.value as Payload) : undefined;
		const token = undoes && value?.[undoes.token];
		return token ? { ...(input as object), token } : input;
	}

	/** Runs an action on the rows as they are; `pass` holds what the actions before it came to in this run. */
	async function run(
		entry: Omit<Entry, "n" | "outcome">,
		pass: Pass,
	): Promise<Ran> {
		const { action, zone, base: seen, undoes, saw } = entry;
		if (broken.has(action.key))
			return { outcome: refuse("internal", 500), changes: [], clashes: [] };
		let input = action.input;
		let clashes: Clash[] = [];
		const edit = editOf(action.route);
		if (edit && seen) {
			const now = await fieldsNow(edit, rows.db(), input, zone);
			if (now) ({ input, clashes } = rebase(edit, input, seen, now, action.at));
		}
		const target = undoes && targetOf(undoes, pass);
		if (target && !target.ok)
			return { outcome: target, changes: [], clashes: [] };
		input = withNewestToken(input, undoes, pass);
		const db = rows.db();
		const tx = rows.begin();
		let outcome = await handle({ ...action, input }, zone, action.key);
		const changes = outcome.ok ? db.changesSince(tx) : [];
		if (
			outcome.ok &&
			undoes &&
			saw &&
			!pass.has(undoes.key) &&
			canonicalJson(saw) !== canonicalJson(prints(changes))
		)
			outcome = refuse("changed_since", 409);
		tx.commit();
		return { outcome, changes, clashes };
	}

	/** The action whose token an input carries. */
	function undoneBy(input: unknown): Entry["undoes"] {
		const token = (input as { token?: unknown } | null)?.token;
		if (typeof token !== "string") return undefined;
		for (const { action, outcome, sentOutcome } of log.entries.values())
			for (const told of [outcome, sentOutcome])
				for (const name of ["undo", "redo"] as const)
					if (told?.ok && (told.value as Payload | null)?.[name] === token)
						return { key: action.key, token: name };
		return undefined;
	}

	return {
		handle,
		/** The person asked for it again. */
		allowAgain: (key: string) => broken.delete(key),
		prints,
		targetOf,
		withNewestToken,
		undoneBy,
		run,
	};
}
