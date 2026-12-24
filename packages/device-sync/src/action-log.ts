// The durable list of actions: the only copy of a write the server does not
// have yet. Every change of it is one stored value, or a series that ends the
// same when it is run again after a crash:
//
//   action:<number>   an action, its first outcome, and when it was sent; or a
//                     mark that it is gone, so its number is not used again
//   batch:<id>        an upload whose answer is not known, and what it settles
//   issue:<key>       an action the newer rows refused, or one that overwrote
//   undo:<id>         an undo copy a sent action left (undo-stash.ts), kept
//                     here because it holds a deleted row and expires in a day
//   note:<key>        what the router keeps for itself (packages/device-server)
//   phone             this phone's name in the head record
//   last              the last upload the server said it stored
//   vault             which vault these belong to, and the highest version of
//                     its head this phone has seen
//
// The app and a background task may have the stores open at once. Either may
// add an action: a number is taken with one atomic swap, and whoever finds it
// taken reads what is there first. Everything else is changed only under the
// lease (lease.ts).
import type { Action, DurableStore, FullRow, Issue, Outcome } from "./types";

/** Sent actions answer a retry of their key and an undo for this long. */
export const KEEP_SENT_MS = 30 * 24 * 60 * 60 * 1000;

export interface Entry {
	n: number;
	action: Action;
	/** The time zone it was made in. */
	zone: string;
	/** What the person was told. The same key answers this for good. */
	outcome: Outcome;
	/** An edit: the fields as the person saw them, in the input's form (edits.ts). */
	base?: Record<string, unknown>;
	/** An undo or redo: the action whose token it carries, and which one. */
	undoes?: { key: string; token: "undo" | "redo" };
	/** A print of each row an undo changed or any action deleted, as it was then. */
	saw?: Record<string, string>;
	/** What it came to when it was sent: its undo token is the one that works. */
	sentOutcome?: Outcome;
	sentAt?: number;
}
/** An action that was refused or undone: only its number and key are left. */
interface Gone {
	n: number;
	gone: number;
}

/** A refused action keeps its entry, so trying again still knows what it was based on. */
export type KeptIssue = Issue & { entry?: Entry };

/** What storing a batch means for one action: sent with this outcome, or dropped. */
export interface Settled {
	key: string;
	outcome?: Outcome;
	issue?: KeptIssue;
}

export interface Batch {
	id: string;
	/** The head version it was made on: it can only be stored while the server has that one. */
	base: number;
	/** The version and content it gives each record, the head among them. */
	wrote: Record<string, { version: number; print: string }>;
	settles: Settled[];
	/** Undo copies written or used up. */
	undo: [id: string, row: FullRow["row"] | null][];
}
/** The last upload the server said it stored, until the feed gives it back. */
export type LastSent = Pick<Batch, "id" | "base" | "wrote">;

interface Vault {
	/** The id of the vault's head record: another key set has another one. */
	head: string;
	mark: number;
}

export type ActionLog = Awaited<ReturnType<typeof openActionLog>>;

/** Writes only this phone has: not sent yet, or refused and undecided. One that cannot be read counts. */
export async function countUnsent(store: DurableStore): Promise<number> {
	let unsent = 0;
	const count = async (prefix: string, done: (value: never) => boolean) => {
		for (const key of await store.keys(prefix)) {
			const value = await store.get(key);
			if (value === null || !done(JSON.parse(value) as never)) unsent++;
		}
	};
	await count(
		"action:",
		(entry: Entry | Gone) => "gone" in entry || entry.sentAt !== undefined,
	);
	await count("issue:", (issue: Issue) => issue.kind !== "refused");
	return unsent;
}

/**
 * Removes the actions: the person signed out, or (`all`) turned protection
 * off. `phone` and `vault` outlive a sign-out, as the mark is what tells an
 * older vault; a vault that is made again starts its versions at 1.
 */
export async function dropActions(
	store: DurableStore,
	{ all }: { all: boolean },
): Promise<void> {
	const kept = ["action:", "batch:", "issue:", "undo:", "note:"];
	for (const prefix of all ? [""] : kept)
		for (const key of await store.keys(prefix)) await store.delete(key);
}

const numbered = (n: number) => `action:${String(n).padStart(12, "0")}`;

export async function openActionLog(
	store: DurableStore,
	now: () => number,
	newName: () => string,
) {
	const entries = new Map<string, Entry>();
	const batches = new Map<string, Batch>();
	const issues = new Map<string, KeptIssue>();
	const undo = new Map<string, FullRow["row"]>();
	let number = 0;
	let phone = "";
	let last: LastSent | null = null;
	let vault: Vault | null = null;

	const read = async <T>(key: string): Promise<T | null> => {
		const value = await store.get(key);
		return value === null ? null : (JSON.parse(value) as T);
	};
	const put = (key: string, value: unknown) =>
		store.set(key, JSON.stringify(value));
	async function all<T>(prefix: string): Promise<[string, T][]> {
		const out: [string, T][] = [];
		for (const key of await store.keys(prefix)) {
			const value = await read<T>(key);
			if (value !== null) out.push([key.slice(prefix.length), value]);
		}
		return out;
	}

	async function load(): Promise<void> {
		const at = now();
		for (const map of [entries, batches, issues, undo]) map.clear();
		// Two first openers: one name wins, both use it.
		await store.swap("phone", null, newName());
		phone = (await store.get("phone")) as string;
		last = await read<LastSent>("last");
		vault = await read<Vault>("vault");
		number = 0;
		for (const [, entry] of await all<Entry | Gone>("action:")) {
			number = Math.max(number, entry.n);
			const done = "gone" in entry ? entry.gone : entry.sentAt;
			if (done && done < at - KEEP_SENT_MS)
				await store.delete(numbered(entry.n));
			else if (!("gone" in entry)) entries.set(entry.action.key, entry);
		}
		for (const [id, batch] of await all<Batch>("batch:"))
			batches.set(id, batch);
		for (const [id, issue] of await all<KeptIssue>("issue:"))
			issues.set(id, issue);
		for (const [id, row] of await all<FullRow["row"]>("undo:"))
			if (Date.parse(String(row.expiresAt)) > at) undo.set(id, row);
			else await store.delete(`undo:${id}`);
	}

	/** Reads the actions another opener added. */
	async function catchUp(): Promise<void> {
		for (;;) {
			const entry = await read<Entry | Gone>(numbered(number + 1));
			if (!entry) return;
			number = entry.n;
			if (!("gone" in entry)) entries.set(entry.action.key, entry);
		}
	}

	/** What a stored batch changes, in memory; answers how many actions it sent. */
	function apply(batch: Pick<Batch, "settles" | "undo">, at: number): number {
		let sent = 0;
		for (const { key, outcome, issue } of batch.settles) {
			const entry = entries.get(key);
			if (!entry) continue;
			if (issue) issues.set(key, issue);
			if (outcome) {
				if (!entry.sentAt) sent++;
				entries.set(key, { ...entry, sentOutcome: outcome, sentAt: at });
			} else entries.delete(key);
		}
		for (const [id, row] of batch.undo)
			if (row) undo.set(id, row);
			else undo.delete(id);
		return sent;
	}

	await load();
	return {
		phone: () => phone,
		entries: entries as ReadonlyMap<string, Entry>,
		batches: batches as ReadonlyMap<string, Batch>,
		issues: issues as ReadonlyMap<string, KeptIssue>,
		undo: undo as ReadonlyMap<string, FullRow["row"]>,
		pending: () => [...entries.values()].filter((e) => !e.sentAt),
		load,
		catchUp,
		apply,
		/** Whether an upload that carries this action may be stored without the phone knowing. */
		inDoubt: (key: string) =>
			[...batches.values()].some((b) => b.settles.some((s) => s.key === key)),

		vault: () => vault,
		async setVault(next: Vault): Promise<void> {
			await put("vault", next);
			vault = next;
		},
		notes: {
			all: () => all<unknown>("note:"),
			set: (key: string, value: unknown) => put(`note:${key}`, value),
			delete: (key: string) => store.delete(`note:${key}`),
		},
		last: () => last,
		async setLast(next: LastSent | null): Promise<void> {
			if (next) await put("last", next);
			else await store.delete("last");
			last = next;
		},

		/**
		 * Keeps an action. False when another opener added one first: it is known
		 * now, and this one has to run again after it.
		 */
		async add(entry: Omit<Entry, "n">): Promise<boolean> {
			const kept: Entry = { ...entry, n: number + 1 };
			const text = JSON.stringify(kept);
			if (!(await store.swap(numbered(kept.n), null, text))) {
				await catchUp();
				return false;
			}
			number = kept.n;
			entries.set(entry.action.key, kept);
			return true;
		},
		/** Before the upload leaves, so a lost answer can still be settled. */
		async sending(batch: Batch): Promise<void> {
			await put(`batch:${batch.id}`, batch);
			batches.set(batch.id, batch);
		},
		/** The batch can never be stored any more. */
		async forget(id: string): Promise<void> {
			await store.delete(`batch:${id}`);
			batches.delete(id);
		},
		/** The server has the batch. Safe to run again: the batch goes last. Answers how many actions it sent. */
		async settle(batch: Batch, at: number): Promise<number> {
			const before = new Map(entries);
			const sent = apply(batch, at);
			for (const { key, issue } of batch.settles) {
				const entry = before.get(key);
				if (issue && entry) await put(`issue:${key}`, issue);
				if (!entry) continue;
				const after = entries.get(key) ?? { n: entry.n, gone: at };
				await put(numbered(entry.n), after satisfies Entry | Gone);
			}
			for (const [id, row] of batch.undo)
				if (row) await put(`undo:${id}`, row);
				else await store.delete(`undo:${id}`);
			if (batches.has(batch.id)) await this.forget(batch.id);
			return sent;
		},
		async list(issue: KeptIssue): Promise<void> {
			await put(`issue:${issue.id}`, issue);
			issues.set(issue.id, issue);
		},
		async dropIssue(id: string): Promise<void> {
			await store.delete(`issue:${id}`);
			issues.delete(id);
		},
	};
}
