// The durable list of actions: the only copy of a write the server does not
// have yet. Every change of it is one stored value, or a series that ends the
// same when it is run again after a crash:
//
//   action:<number>   an action, its first outcome, and when it was sent
//   batch:<id>        an upload whose answer is not known, and what it settles
//   issue:<key>       an action the newer rows refused, or one that overwrote
//   undo:<id>         an undo copy a sent action left (undo-stash.ts), kept
//                     here because it holds a deleted row and expires in a day
//   phone, head       this phone's name in the head record, and the highest
//                     version of the head it has seen
import type { Action, DurableStore, FullRow, Issue, Outcome } from "./types";

/** Sent actions answer a retry of their key and an undo for this long. */
const KEEP_SENT_MS = 30 * 24 * 60 * 60 * 1000;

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
	/** An undo: a print of each row it changed, as it was then. */
	saw?: Record<string, string>;
	/** What it came to when it was sent: its undo token is the one that works. */
	sentOutcome?: Outcome;
	sentAt?: number;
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
	settles: Settled[];
	/** Undo copies written or used up. */
	undo: [id: string, row: FullRow["row"] | null][];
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
	await count("action:", (entry: Entry) => entry.sentAt !== undefined);
	await count("issue:", (issue: Issue) => issue.kind !== "refused");
	return unsent;
}

/**
 * Removes the actions: the person signed out, or (`all`) turned protection
 * off. `phone` and `head` outlive a sign-out, as the mark is what tells an
 * older vault; a vault that is made again starts its versions at 1.
 */
export async function dropActions(
	store: DurableStore,
	{ all }: { all: boolean },
): Promise<void> {
	for (const prefix of all ? [""] : ["action:", "batch:", "issue:", "undo:"])
		for (const key of await store.keys(prefix)) await store.delete(key);
}

const numbered = (n: number) => `action:${String(n).padStart(12, "0")}`;

export async function openActionLog(
	store: DurableStore,
	now: number,
	newName: () => string,
) {
	async function all<T>(prefix: string): Promise<[string, T][]> {
		const out: [string, T][] = [];
		for (const key of await store.keys(prefix)) {
			const value = await store.get(key);
			if (value !== null)
				out.push([key.slice(prefix.length), JSON.parse(value) as T]);
		}
		return out;
	}
	const put = (key: string, value: unknown) =>
		store.set(key, JSON.stringify(value));

	let phone = await store.get("phone");
	if (phone === null) {
		phone = newName();
		await store.set("phone", phone);
	}
	let headMark = Number((await store.get("head")) ?? 0);
	const entries = new Map<string, Entry>();
	let last = 0;
	for (const [, entry] of await all<Entry>("action:")) {
		last = Math.max(last, entry.n);
		if (entry.sentAt && entry.sentAt < now - KEEP_SENT_MS)
			await store.delete(numbered(entry.n));
		else entries.set(entry.action.key, entry);
	}
	const batches = new Map(await all<Batch>("batch:"));
	const issues = new Map(await all<KeptIssue>("issue:"));
	const undo = new Map<string, FullRow["row"]>();
	for (const [id, row] of await all<FullRow["row"]>("undo:")) {
		if (Date.parse(String(row.expiresAt)) > now) undo.set(id, row);
		else await store.delete(`undo:${id}`);
	}

	async function saveIssue(issue: KeptIssue) {
		await put(`issue:${issue.id}`, issue);
		issues.set(issue.id, issue);
	}
	async function dropIssue(id: string) {
		await store.delete(`issue:${id}`);
		issues.delete(id);
	}

	return {
		phone,
		entries: entries as ReadonlyMap<string, Entry>,
		batches: batches as ReadonlyMap<string, Batch>,
		issues: issues as ReadonlyMap<string, KeptIssue>,
		undo: undo as ReadonlyMap<string, FullRow["row"]>,
		pending: () => [...entries.values()].filter((e) => !e.sentAt),
		headMark: () => headMark,
		async markHead(version: number) {
			await store.set("head", String(version));
			headMark = version;
		},
		/** Keeps an action. Nothing is kept when the store refuses it. */
		async add(entry: Omit<Entry, "n">): Promise<void> {
			const n = last + 1;
			const kept = { ...entry, n };
			await put(numbered(n), kept);
			last = n;
			entries.set(entry.action.key, kept);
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
			let sent = 0;
			for (const { key, outcome, issue } of batch.settles) {
				const entry = entries.get(key);
				if (!entry) continue;
				if (issue) await saveIssue(issue);
				if (outcome) {
					const done = { ...entry, sentOutcome: outcome, sentAt: at };
					await put(numbered(entry.n), done);
					entries.set(key, done);
					sent++;
				} else {
					await store.delete(numbered(entry.n));
					entries.delete(key);
				}
			}
			for (const [id, row] of batch.undo) {
				if (row) await put(`undo:${id}`, row);
				else await store.delete(`undo:${id}`);
				if (row) undo.set(id, row);
				else undo.delete(id);
			}
			if (batches.has(batch.id)) await this.forget(batch.id);
			return sent;
		},
		dropIssue,
	};
}
