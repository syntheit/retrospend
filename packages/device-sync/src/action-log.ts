// The durable list of actions: the only copy of a write the server does not
// have yet. Every change of it is one stored value, or a series that ends the
// same when it is run again after a crash (stored-keys.ts marks each):
//
//   action:<number>   an action, its first outcome, and when it was sent; or
//                     what is left of one that is gone, so that its number is
//                     not used again and its key answers the same; or a mark
//                     that other rates hold from here on
//   batch:<id>        an upload no head has spoken of yet, and what it settles
//   issue:<key>       an action the newer rows refused, or one that overwrote
//   aside:<id>        rows this phone had and a restored server does not
//                     (aside.ts), until the person keeps or discards them
//   undo:<id>         an undo copy a sent action left (undo-stash.ts), kept
//                     here because it holds a deleted row and expires in a day
//   rates:<id>        the rates in use: the pending actions were priced with them
//   note:<key>        what the router keeps for itself (packages/device-server)
//   phone             this phone's name in the head record
//   vault             which vault and protection period these belong to, and
//                     the versions of its head this phone has seen
//
// The app and a background task may have the stores open at once. Either may
// add an action: a number is taken with one atomic swap, and whoever finds it
// taken reads what is there first. Everything else is changed only under the
// lease (lease.ts), and only over what this opener read.
import type { KnownUploads } from "@retrospend/crypto";
import type { Aside } from "./aside";
import type { Payload } from "./records";
import type { Sealing } from "./sealing";
import {
	keysOf,
	type NamesMarked,
	namesMarked,
	openStored,
	storedKey,
} from "./stored-keys";
import type { Action, DurableStore, FullRow, Issue, Outcome } from "./types";
import type { Named } from "./unread";

export type { Aside };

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
	/** What the rows it changed named and do not any more, for its undo (unread.ts). */
	names?: Named[];
	/** The rows it put in, by table and key: while they are all there, it is done. */
	made?: { table: string; key: Record<string, unknown> }[];
	/** What it came to when it was sent: its undo token is the one that works. */
	sentOutcome?: Outcome;
	sentAt?: number;
	/** Of the undo of a Keep: the brought-along rows it took out when the person asked, which are listed (undo-keep.ts). */
	took?: string[];
	/**
	 * It ran, and there was nothing to send: by rows of a vault that nothing proves
	 * (prepare.ts, `isDone`). It runs again with each upload until one is proven, and
	 * holds up nothing meanwhile: neither new rates nor what waits for those, and no
	 * person is told of a change that the server lacks. Gone when there is something to
	 * send after all.
	 */
	isIdle?: true;
}
/** An action that was refused or undone: its number, its key and what that key answers. */
interface Gone {
	n: number;
	gone: number;
	key?: string;
	outcome?: Outcome;
	/** Not an action: from this number on, these rates hold. */
	rates?: string;
}

/** A refused action keeps its entry, so trying again still knows what it was based on. */
type KeptIssue = Issue & { entry?: Entry };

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
	/** It had nothing for the server, so it is settled as it is. */
	local?: true;
	/** What the head counts it as (counts.ts). No other upload has this number, stored or not. None in one of an older app. */
	as?: { writer: string; count: number };
	/** The version, content and sealing it gives each record, the head among them. */
	wrote: Record<string, { version: number; payload: Payload; seal: Sealing }>;
	settles: Settled[];
	/** Undo copies written or used up. */
	undo: [id: string, row: FullRow["row"] | null][];
}

export interface Vault {
	/** The id of the vault's head record: another key set has another one. */
	head: string;
	/** Nothing below this version of it is accepted. A restore the person goes along with lowers it. */
	mark: number;
	/** The highest version of it ever confirmed: never lowered while the period lasts. */
	highest: number;
	/** The secret of the protection period this phone is in (period.ts). */
	period?: string;
	/** The periods this phone has left: a head of one of them is an old vault served again. */
	left?: string[];
	/** The account, for a receipt read without its keys. */
	userId?: string;
	/** The name this phone counts its uploads under (counts.ts). */
	writer?: string;
	/** The last number it gave an upload under that name, whatever became of it. */
	tried?: number;
	/** Every upload this phone ever knew of in the period, also when its rows are gone from the cache. */
	knows?: KnownUploads;
	/** The end of the period (period.ts) for which all that the server lacks of this phone's rows is set aside. Gone with the next row that is taken in. */
	beside?: string;
	/** The server has the vault of another period: nothing is dropped, and nothing sent. */
	isOther?: true;
}

export type ActionLog = Awaited<ReturnType<typeof openActionLog>>;

/** Whether an unsent-marked entry is settled after all. A new name of that mark has to say. */
const SETTLED: Record<NamesMarked<"unsent">, (value: never) => boolean> = {
	action: (entry: Entry | Gone) =>
		"gone" in entry || entry.sentAt !== undefined,
	issue: (issue: Issue) => issue.kind !== "refused",
	aside: () => false,
};

/** An entry of the unsent mark: its name, its key, and its text, null when it cannot be read. */
export type UnsentEntry = [NamesMarked<"unsent">, string, string | null];

/** Every entry of the unsent mark, as it is now. */
async function unsentEntries(store: Pick<DurableStore, "get" | "keys">) {
	const entries: UnsentEntry[] = [];
	for (const name of namesMarked("unsent"))
		for (const key of (await keysOf(store, name)).sort())
			entries.push([name, key, await store.get(key)]);
	return entries;
}

/** The actions there is nothing to send of, as far as anybody knows. */
const idleIn = (entries: readonly UnsentEntry[]): ReadonlySet<string> =>
	new Set(
		entries.flatMap(([name, key, value]) =>
			name === "action" && value && (JSON.parse(value) as Entry).isIdle
				? [key]
				: [],
		),
	);

/** How often a store that keeps changing is read before it is counted roughly. */
const SETTLE_READS = 5;

/**
 * What only this phone has: writes not sent yet, or refused or set aside and
 * undecided. One that cannot be read counts. A retried action whose refusal is
 * still there (the app died between the two) is the one change, not two. The
 * refusal of the phone's own work is counted beside it.
 *
 * `leftOut`: the keys of entries a caller does not count, told from the same
 * read the count is made of, so the two can't disagree. Unless it says otherwise,
 * what there is nothing to send of (`isIdle`).
 *
 * A sync or a retry moves a change from an action to a refusal or back while
 * this reads, so it reads until two reads agree. When five never do, the last
 * one is counted with nothing left out, a refusal also beside its action, and
 * never as none. That count can still miss a change that was moving.
 */
export async function countUnsent(
	store: Pick<DurableStore, "get" | "keys">,
	leftOut: (entries: readonly UnsentEntry[]) => ReadonlySet<string> = idleIn,
): Promise<number> {
	let entries = await unsentEntries(store);
	let isStill = false;
	for (let reads = 1; !isStill && reads < SETTLE_READS; reads++) {
		const again = await unsentEntries(store);
		isStill = JSON.stringify(again) === JSON.stringify(entries);
		entries = again;
	}
	const without = isStill ? leftOut(entries) : undefined;
	let unsent = 0;
	/** The keys of the actions counted: a refusal under one of them is the same change. */
	const counted = new Set<string>();
	// The actions come first (namesMarked).
	for (const [name, key, value] of entries) {
		const held = value === null ? null : JSON.parse(value);
		if (held !== null && SETTLED[name](held as never)) continue;
		if (name === "action" && held?.action && !held.action.job)
			counted.add(held.action.key);
		if (isStill && name === "issue" && held && counted.has(held.id)) continue;
		if (without?.has(key)) continue;
		unsent++;
	}
	return isStill ? unsent : Math.max(1, unsent);
}

/**
 * The actions of `countUnsent` alone: writes that wait to be sent. A refused or
 * set-aside change stays on the phone when protection ends; a waiting one does
 * not. One that cannot be read counts, and so does an idle one: it is sent on then,
 * as no vault will prove it any more.
 */
export async function countWaiting(
	store: Pick<DurableStore, "get" | "keys">,
): Promise<number> {
	let waiting = 0;
	for (const key of await keysOf(store, "action")) {
		const value = await store.get(key);
		const held = value === null ? null : (JSON.parse(value) as Entry | Gone);
		if (held && ("gone" in held || held.sentAt || held.action.job)) continue;
		waiting++;
	}
	return waiting;
}

/** Whether a phone's store holds a protection period that has not ended (period.ts). Rejects when that cannot be read: whoever asks must not take it for a no. */
export async function holdsPeriod(
	store: Pick<DurableStore, "get">,
): Promise<boolean> {
	const text = await store.get(storedKey("vault"));
	return text !== null && (JSON.parse(text) as Vault).period !== undefined;
}

const numbered = (n: number) => String(n).padStart(12, "0");

const KEEP = "keep:";
/** The action that puts a set-aside choice back has this key. */
export const keepKeyOf = (asideId: string) => KEEP + asideId;
/** The choice an action puts back, or null for any other action. */
const keptBy = (key: string) =>
	key.startsWith(KEEP) ? key.slice(KEEP.length) : null;

export async function openActionLog(
	durable: DurableStore,
	now: () => number,
	newName: () => string,
) {
	const store = openStored(durable);
	const entries = new Map<string, Entry>();
	/** What the key of an action that is gone answers. */
	const answers = new Map<string, Outcome>();
	const batches = new Map<string, Batch>();
	const issues = new Map<string, KeptIssue>();
	const asides = new Map<string, Aside>();
	const undo = new Map<string, FullRow["row"]>();
	let number = 0;
	let phone = "";
	let vault: Vault | null = null;
	/** The rates that hold after the last number read. */
	let rates: { id: string; rows: FullRow[] } | null = null;

	const pending = () => [...entries.values()].filter((e) => !e.sentAt);
	/** Of those, what there is to send: the person was told a price of it, which has to come out again. */
	const unsent = () => pending().filter((e) => !e.isIdle);

	/** Takes in what a number holds. */
	function learn(entry: Entry | Gone): void {
		number = Math.max(number, entry.n);
		if (!("gone" in entry)) entries.set(entry.action.key, entry);
		else if (entry.key && entry.outcome) answers.set(entry.key, entry.outcome);
	}
	async function useRates(id: string | undefined): Promise<void> {
		if (!id || id === rates?.id) return;
		const rows = await store.read<FullRow[]>("rates", id);
		if (rows) rates = { id, rows };
	}

	async function load(): Promise<void> {
		const at = now();
		for (const map of [entries, answers, batches, issues, asides, undo])
			map.clear();
		// Two first openers: one name wins, both use it.
		await store.add("phone", undefined, newName());
		phone = (await store.read<string>("phone")) as string;
		vault = await store.read<Vault>("vault");
		number = 0;
		// Before the actions: an upload settled in between is then only settled
		// again, and never missed while its actions still look unsent.
		for (const [id, batch] of await store.all<Batch>("batch"))
			batches.set(id, batch);
		const numbers = await store.all<Entry | Gone>("action");
		const inUse = numbers
			.flatMap(([, e]) => ("gone" in e && e.rates) || [])
			.at(-1);
		for (const [id, entry] of numbers) {
			learn(entry);
			const done = "gone" in entry ? entry.gone : entry.sentAt;
			if (!done || done >= at - KEEP_SENT_MS) continue;
			// The newest number tells every opener where the list ends.
			if (id === numbers.at(-1)?.[0]) continue;
			if ("gone" in entry && entry.rates && entry.rates === inUse) continue;
			await store.delete("action", id);
			if (!("gone" in entry)) entries.delete(entry.action.key);
		}
		await useRates(inUse);
		for (const [id, issue] of await store.all<KeptIssue>("issue"))
			issues.set(id, issue);
		for (const [id, aside] of await store.all<Aside>("aside"))
			asides.set(id, aside);
		// An undo made in time is run again as of then, however long the phone was
		// offline since, and may need the only copy left.
		const isNeeded = pending().some((entry) => entry.undoes);
		for (const [id, row] of await store.all<FullRow["row"]>("undo"))
			if (isNeeded || Date.parse(String(row.expiresAt)) > at) undo.set(id, row);
			else await store.delete("undo", id);
	}

	/** Reads the actions another opener added. */
	async function catchUp(): Promise<void> {
		for (;;) {
			const next = numbered(number + 1);
			const entry = await store.read<Entry | Gone>("action", next);
			if (!entry) return;
			learn(entry);
			if ("gone" in entry) await useRates(entry.rates);
			// An undo of a kept choice listed it again, before it took its number.
			else if (entry.undoes) {
				const aside = await store.read<Aside>("aside", entry.action.key);
				if (aside) asides.set(aside.id, aside);
			}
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
				asides.delete(keptBy(key) ?? "");
			} else {
				entries.delete(key);
				// An undo of a kept choice that was refused: its rows stay.
				asides.delete(key);
				answers.set(key, answerOf(entry, issue));
			}
		}
		for (const [id, row] of batch.undo)
			if (row) undo.set(id, row);
			else undo.delete(id);
		return sent;
	}
	const answerOf = (entry: Entry, issue: KeptIssue | undefined): Outcome =>
		issue?.kind === "refused"
			? { ok: false, error: issue.error }
			: entry.outcome;

	async function forget(id: string): Promise<void> {
		await store.delete("batch", id);
		batches.delete(id);
	}

	await load();
	return {
		phone: () => phone,
		entries: entries as ReadonlyMap<string, Entry>,
		answers: answers as ReadonlyMap<string, Outcome>,
		batches: batches as ReadonlyMap<string, Batch>,
		issues: issues as ReadonlyMap<string, KeptIssue>,
		/**
		 * The issues of a protected account. Not a refusal of an action that is in
		 * the journal again: that one is sent, or refused anew. (device-account's
		 * send-on.ts goes by the refusal instead: it has nothing to run it on.)
		 */
		listed: (): KeptIssue[] =>
			[...issues.values()].filter(
				({ id, kind }) => kind !== "refused" || !entries.has(id),
			),
		undo: undo as ReadonlyMap<string, FullRow["row"]>,
		pending,
		unsent,
		load,
		catchUp,
		apply,
		vault: () => vault,
		async setVault(next: Vault): Promise<void> {
			await store.put("vault", undefined, next);
			vault = next;
		},
		notes: {
			all: () => store.all<unknown>("note"),
			set: (key: string, value: unknown) => store.set("note", key, value),
			delete: (key: string) => store.delete("note", key),
		},

		/** The rates in use, and a name for them; null before the first. */
		rates: () => rates,
		/**
		 * Puts other rates in use, unless something is pending: it was priced with
		 * the ones there are, and is run again until it is sent. The change takes a
		 * number as an action does, so a write that got in first, by any opener,
		 * keeps its rates, and one that comes after knows of the new ones.
		 */
		async useOther(given: FullRow[]): Promise<"same" | "used" | "wait"> {
			// Whatever order the server gave them in.
			const rows = [...given].sort((a, b) => (a.id < b.id ? -1 : 1));
			if (rates && JSON.stringify(rates.rows) === JSON.stringify(rows))
				return "same";
			await catchUp();
			if (rates && unsent().length > 0) return "wait";
			const id = newName();
			// Only these: one who slept from here on would find newer ones in use.
			const old = await keysOf(durable, "rates");
			await store.add("rates", id, rows);
			const n = number + 1;
			const mark: Gone = { n, gone: now(), rates: id };
			if (!(await store.add("action", numbered(n), mark))) {
				await store.delete("rates", id);
				await catchUp();
				return "wait";
			}
			number = n;
			rates = { id, rows };
			for (const key of old) await durable.delete(key);
			return "used";
		},

		/**
		 * Keeps an action. False when another opener added one first: it is known
		 * now, and this one has to run again after it.
		 */
		async add(entry: Omit<Entry, "n">): Promise<boolean> {
			const kept: Entry = { ...entry, n: number + 1 };
			if (!(await store.add("action", numbered(kept.n), kept))) {
				await catchUp();
				return false;
			}
			learn(kept);
			return true;
		},
		/** Whether there is nothing to send of it, for now. */
		async setIdle(key: string, isIdle: boolean): Promise<void> {
			const entry = entries.get(key);
			if (!entry || !!entry.isIdle === isIdle) return;
			const { isIdle: _was, ...rest } = entry;
			const next: Entry = isIdle ? { ...rest, isIdle } : rest;
			await store.put("action", numbered(entry.n), next);
			entries.set(key, next);
		},
		/** Before the upload leaves, so a lost answer can still be settled. */
		async sending(batch: Batch): Promise<void> {
			await store.put("batch", batch.id, batch);
			batches.set(batch.id, batch);
		},
		/** The batch can never be stored any more. */
		forget,
		/** The server has the batch. Safe to run again: the batch goes last. Answers how many actions it sent. */
		async settle(batch: Batch, at: number): Promise<number> {
			const before = new Map(entries);
			const listed = new Set(asides.keys());
			const sent = apply(batch, at);
			for (const { key, issue, outcome: isSent } of batch.settles) {
				const entry = before.get(key);
				const kept = isSent && keptBy(key);
				if (kept) await store.delete("aside", kept);
				if (!isSent && listed.has(key)) await store.delete("aside", key);
				if (!entry) continue;
				if (issue) await store.put("issue", key, issue);
				const { n } = entry;
				const outcome = answerOf(entry, issue);
				const after = entries.get(key) ?? { n, gone: at, key, outcome };
				await store.put("action", numbered(n), after satisfies Entry | Gone);
			}
			for (const [id, row] of batch.undo)
				if (row) await store.put("undo", id, row);
				else await store.delete("undo", id);
			if (batches.has(batch.id)) await forget(batch.id);
			return sent;
		},
		async list(issue: KeptIssue): Promise<void> {
			// Listed without the lease: over whatever another opener said of it.
			await store.read("issue", issue.id);
			await store.put("issue", issue.id, issue);
			issues.set(issue.id, issue);
		},
		async dropIssue(id: string): Promise<void> {
			await store.delete("issue", id);
			issues.delete(id);
		},

		/** Undecided: not the ones an action is putting back. */
		asides: () =>
			[...asides.values()].filter(({ id }) => !entries.has(keepKeyOf(id))),
		async setAside(aside: Aside): Promise<void> {
			await store.put("aside", aside.id, aside);
			asides.set(aside.id, aside);
		},
		async dropAside(id: string): Promise<void> {
			await store.delete("aside", id);
			asides.delete(id);
		},
	};
}
