// The interfaces between the phone's packages for a protected account
// (docs/roadmap/e2ee-plan-2026-12-24.md, "Frozen interfaces"). This file owns
// them; device-db, device-server and the app import them from here. A name may
// gain a field and never lose or change one.

import type { RecordModel } from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type {
	VaultChangesDto,
	VaultWritesDto,
} from "@retrospend/api-contract/vault";
import type { Primitives, RecordKey } from "@retrospend/crypto";

/** One personal write a person (or a background job) asked for. The durable unit. */
export interface Action {
	/** The idempotency key; also the outbox entry's key. */
	key: string;
	/** Contract path, for example ["expenses", "create"]. */
	route: readonly string[];
	/** The validated contract input. */
	input: unknown;
	/** ISO time; the clock every replay sees. */
	at: string;
	/** 32 random bytes, base64url; every id and token made during a run comes from it. */
	seed: string;
	/** Set for work the phone does by itself. */
	job?: "post" | "freeze" | "close";
}

export type Refusal = { code: string; status: number; data?: unknown };
export type Outcome =
	| { ok: true; value: unknown }
	| { ok: false; error: Refusal };

/** Provided by packages/device-server: runs a real handler over a device database. */
export interface Handlers {
	run(
		db: DeviceDb,
		call: {
			route: readonly string[];
			input: unknown;
			at: string;
			seed: string;
			userId: string;
			timeZone: string;
		},
	): Promise<Outcome>;
	/**
	 * The preview of a write this package runs itself (a kept choice): the figures
	 * before and after `write`, as the preview twin of a money route answers them.
	 * It calls `write` once and answers its refusal as it is. Whatever it leaves
	 * in the database is rolled back.
	 */
	preview?(
		db: DeviceDb,
		call: {
			write: () => Promise<Outcome>;
			at: string;
			userId: string;
			timeZone: string;
		},
	): Promise<Outcome>;
	/**
	 * Whether a budget movement that is kept after a restore may go in now, over
	 * the rows as they are before it. Asked for each one, whatever its kind, in
	 * the order they were made. A refusal (`not_enough_left`, `month_closed`)
	 * leaves the choice listed. One with `data: {madeAgain: true}` is of a row the
	 * app makes by itself, and leaves out no more than that. Of an income rule:
	 * what the rules moved for that income and the record of their run, so they
	 * run again where they still apply. Of a month's funding: the row alone, and
	 * the whole choice is refused when it holds an undo of it. Without this method
	 * no movement is kept.
	 */
	checkMove?(
		db: DeviceDb,
		call: {
			/** The BudgetMovement as it was stored. */
			row: FullRow["row"];
			at: string;
			userId: string;
			timeZone: string;
		},
	): Promise<Outcome>;
}

/** Provided by packages/device-db. */
export interface DeviceDb {
	/** The Prisma-shaped client the services get. */
	readonly client: unknown;
	/** Adds or replaces rows; no triggers, no checks. */
	load(rows: Iterable<FullRow>): void;
	/** Takes rows out as they are; no triggers, no checks. */
	unload(rows: Iterable<Pick<FullRow, "table" | "id">>): void;
	/** Every row of a table. */
	all(table: string): FullRow[];
	begin(): DeviceTx;
	/** Net change per row since `tx` began, triggers included. */
	changesSince(tx: DeviceTx): RowChange[];
}

/**
 * A snapshot of every table. Snapshots nest: a rollback puts the tables back
 * as they were at `begin`, whatever was committed in between, and a commit
 * keeps them. Either one ends the snapshot and every later one.
 */
export interface DeviceTx {
	commit(): void;
	rollback(): void;
}

/** Every column, in the inventory's wire form; a table outside the inventory as JSON, times as ISO text. */
export interface FullRow {
	table: string;
	id: string;
	row: Record<string, unknown>;
}

/** Rows to put in and rows to take out. */
export interface RowEdits {
	put: FullRow[];
	drop: Pick<FullRow, "table" | "id">[];
	/** Of the ones to put in, those no record is behind. */
	made: FullRow[];
}

export interface RowChange {
	table: string;
	id: string;
	before: FullRow["row"] | null;
	after: FullRow["row"] | null;
}

export type SyncResult = {
	pulled: number;
	/** Actions the server now holds. */
	sent: number;
	issues: number;
	/**
	 * `offline`: the server did not take everything; call again later.
	 * `syncing`: what the phone holds is not known to be up to date: the server's
	 * feed is behind, no head record was opened yet, or another opener of the
	 * same stores is syncing. Nothing is dropped, and what was sent is only
	 * counted once the feed shows it; call again.
	 * `full`: everything the server has is here, and it takes no more: the
	 * account holds as much as it may. What this phone has stays pending and goes
	 * out once something was deleted, here or on another phone.
	 */
	status: "ok" | "offline" | "locked" | "syncing" | "full";
	/**
	 * With `syncing`: the server has the vault of another protection period.
	 * Nothing is taken in, dropped or sent, and calling again changes nothing
	 * until the host starts over (`period.startOver`) or the server gives this
	 * phone's own vault again.
	 */
	otherPeriod?: true;
	/**
	 * The rates this phone uses are not known to be the ones the server has, so
	 * nothing that comes due should be booked. Also with `ok`. What causes it, and
	 * what ends it:
	 * - A write came in while they were fetched, and was priced with the old
	 *   ones: the next quiet sync. (This one tries again a few times itself.)
	 * - The call for them failed: the next one that works. The sync goes on
	 *   without them.
	 * - Writes priced with the old ones cannot be uploaded because of an open
	 *   issue: settling that issue.
	 * - The sync stopped before it could ask (`offline`, `locked`, `syncing`):
	 *   the next one that gets there.
	 * Absent only when they are in step.
	 */
	ratesWait?: true;
};

/** What the phone that turned protection off left with the server: the period ended on purpose, at this head. */
export interface Receipt {
	head: number;
	/** `receiptTag` of the crypto package, over the other two. */
	tag: string;
	/** The uploads it knew of, sealed (`sealKnownUploads`): always RECEIPT_KNOWS_CHARS characters, which the server only keeps. */
	knows: string;
}

/**
 * What the receipts say of a period that ended on purpose.
 * - `whole`: the phone that turned it off handed back all that this one knew of.
 * - `lacking`: it handed back all it had, and did not know of an upload this
 *   phone knows.
 * - `incomplete`: it said itself that records were lost; or it knew all that
 *   this phone can count, and this one took rows in that nothing accounts for.
 */
export type PeriodEnd = "whole" | "lacking" | "incomplete";

/**
 * What a person goes on with. `without`: they were told that records are lost,
 * or that this phone may have some the server has not, and said yes with their
 * password. Only that confirm sets it, never an answer of the server.
 */
export interface Accepted {
	without?: true;
	/** Their password alone, on a phone that is in no period and so can read no receipt. */
	word?: true;
}

/** Provided by packages/device-sync. */
export interface ProtectedStore {
	/**
	 * Over confirmed rows plus pending actions. `previews`: the write this is the
	 * dry run of. While records are missing it is refused here as it is there: the
	 * two run on other rows then.
	 */
	read(call: {
		route: readonly string[];
		input: unknown;
		previews?: { route: readonly string[]; input: unknown };
	}): Promise<Outcome>;
	/**
	 * The id of the category an entry names, when nobody here can read it: `read`
	 * answers that entry without one. A write that says none leaves it as it is.
	 */
	unreadCategoryOf(
		model: "expense" | "sharedTransaction",
		id: string,
	): Promise<string | null>;
	/** Durable before it answers; the same key gives the same outcome. */
	write(action: Action): Promise<Outcome>;
	/** What `write` answered to this key, without running anything; null when it has none. */
	answerTo(key: string): Promise<Outcome | null>;
	/** Always one that starts after the call: a sync already on its way may have read before a write it should show. */
	sync(): Promise<SyncResult>;
	issues(): Promise<Issue[]>;
	/**
	 * Whether the rows are possibly incomplete, to be said wherever they are shown
	 * or exported: a record cannot be read or was given up, or `isUnsure`. It ends
	 * once every record is one this phone can show. False for a vault that is
	 * empty or still on its way, where `read` answers `not_ready`.
	 */
	isPartial(): Promise<boolean>;
	/**
	 * Whether more may be missing than this phone can count: the vault holds a
	 * record back, or its head cannot be read. A phone that had its rows before
	 * goes on as ever. One that never read a head, also because there is none,
	 * answers `read` over every record that opened, and writes and sends nothing.
	 */
	isUnsure(): Promise<boolean>;
	/**
	 * Whether nobody can say yet what the rows come to: a record cannot be read
	 * and was not given up, or `isUnsure`. A month is not closed then, and a write
	 * that needs what is missing is refused (`record_unreadable`). Once the person
	 * gave it up it is gone, and everything goes by the rows that are left.
	 */
	isUnread(): Promise<boolean>;
	/** Lists an action that was never run as refused, for the person: `retry` runs it, `discard` lets it go. Durable before it answers. */
	report(action: Action, error: Refusal): Promise<void>;
	/**
	 * Run a refused action again, keep what was set aside, or read a record
	 * again. Of a kept choice the value is `{undo}`, a token: written with the
	 * route ["sync", "undo"] as `{token}`, it takes the rows out again and lists
	 * the choice as before. It is refused (`still_used`) while something else uses
	 * a row the person chose (undo-keep.ts). A record the server went back on is kept: this phone's change of it
	 * is made again on the server's copy. A refusal leaves the issue.
	 *
	 * `kind`: what the list said of this id when the person looked, as one id can
	 * be two issues (an account's `check_balance` and its own damaged record), and
	 * an issue can become another one meanwhile. When it is not listed any more
	 * nothing is done, and the refusal is `not_listed`. `cannot_retry`: there is
	 * nothing to run again, as of a `check_balance`.
	 */
	retry(id: string, kind: Issue["kind"]): Promise<Outcome>;
	/** What `retry` of a set-aside choice would do, or why it cannot: a dry run of the same write (Handlers.preview). */
	preview(id: string): Promise<Outcome>;
	/**
	 * Drop a refused action or what was set aside. A record: what its `discarding`
	 * says, at the next sync; one that is `refused` rejects. `kind` as for `retry`.
	 * `seen`: of a `check_balance`, what the list carried when the person looked:
	 * their word is on that balance and no other. `changed_since`: it is another
	 * one by now, or none was given, and the question stays.
	 */
	discard(id: string, kind: Issue["kind"], seen?: string): Promise<Discarded>;
	/** What the router must still know after a restart. Durable before `set` and `delete` answer. */
	notes: {
		all(): Promise<[key: string, value: unknown][]>;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
	};
	/** The protection period this phone is in: from one turning on to the next turning off. */
	period: {
		/** Its secret, 32 bytes as base64url, and the highest head this phone confirmed in it, whatever a restore did since. Null before the first pull. */
		known(): Promise<{ secret: string; head: number } | null>;
		/**
		 * The receipt for turning protection off with the rows of this head, the one
		 * this phone is in step with unless it is named. It says that these rows are all that any
		 * phone had confirmed, so it is null unless this phone is in step with that
		 * head: the records add up to it, nothing waits to be sent or decided, and
		 * nothing is owed.
		 */
		receiptFor(head?: number): Promise<Receipt | null>;
		/**
		 * The receipt for turning protection off without the records that are lost,
		 * at the head the server has. It says so itself, so it reads `incomplete` on
		 * every phone. On a phone that does not know the period no other can read
		 * it: each keeps its rows. Null without a head on the server, or with one of
		 * another period.
		 */
		receiptWithout(): Promise<Receipt | null>;
		/** The ids of the records another phone may have a newer copy of than the vault: given up, or put back from an older one. */
		owed(): Promise<string[]>;
		/**
		 * What they say of this phone's period; null: nothing. After anything but
		 * `whole` the rows stay until the person decides. It needs no account key.
		 */
		read(receipts: readonly Receipt[]): Promise<PeriodEnd | null>;
		/** Whether one of them reads as `whole`, or as anything else where the person accepted that; or the person's word is enough. */
		fits(receipts: readonly Receipt[], how?: Accepted): Promise<boolean>;
		/**
		 * Sets aside what this phone has confirmed and `rows`, all the server has now
		 * in the clear, do not: before its copy goes although the phone that ended
		 * the period lacked some of it. Remembered for these very receipts; stopped
		 * halfway it is done again and lists the same. Rows in the clear say nothing
		 * of when they were changed, so what was changed there since is listed too.
		 * Whatever this phone holds is looked at, also half a first pull or rows
		 * that wait for the next vault (holding.ts), and it needs no account key.
		 */
		keepBeside(
			rows: readonly WireRecord[],
			receipts: readonly Receipt[],
			how?: Accepted,
		): Promise<void>;
		/**
		 * Whether this phone's copy may go: they read as `whole`; or the person
		 * accepted less, and `keepBeside` was done for these very receipts, with
		 * nothing taken in since.
		 */
		mayGo(receipts: readonly Receipt[], how?: Accepted): Promise<boolean>;
		/**
		 * Before the actions go to the server as ordinary calls: the ones in an upload
		 * that got no answer, and that the phone which ended the period knew of, are
		 * sent already. It needs no account key.
		 */
		settleKnown(receipts: readonly Receipt[]): Promise<void>;
		/**
		 * Goes on with the vault the server has now: the next sync pulls its rows and
		 * runs the pending actions on them. Only with a receipt that fits; answers
		 * whether it did. The confirmed rows are dropped when it reads as `whole`.
		 * Otherwise they stay until that sync, which sets aside what the new vault
		 * lacks of them.
		 */
		startOver(receipts: readonly Receipt[], how?: Accepted): Promise<boolean>;
		/** Uploads a new head, with nothing else when nothing is pending, so a receipt already shown is out of date. False: not confirmed. */
		raiseHead(): Promise<boolean>;
	};
	/** Confirmed or pending rows changed: refresh the screens. */
	onChange(listener: () => void): () => void;
}

/**
 * What the person has to know or decide.
 * - `refused`: the newer rows refuse the action; its input is kept.
 * - `overwritten`: for information: two phones changed the same field.
 * - `held`: an unsent action of a protection period that is not the server's.
 *   It stays pending, and cannot be tried again before the host starts over.
 * - `set_aside`: the server was restored, or a period ended (`ended`), without
 *   these rows, which this phone has: one choice, to keep or to discard whole.
 * - `unreadable`: made by a newer app or under a key this phone lacks; `why`
 *   says which.
 * - `altered`: not what a phone of this account sealed for that place. A phone
 *   with a good copy writes that again by itself, and lists nothing.
 * - `older`: the server went back to an older version than this phone holds.
 * - `forked`: another content under the version this phone holds.
 * - `missing`: this phone holds it and the server no longer does.
 * - `withheld`: the vault's checksum does not fit the records the server gave:
 *   it holds one back, or gave an old copy of one.
 * - `check_balance`: an account whose balance nobody can vouch for: it, or
 *   something its balance hangs on, went back from an older copy. An ordinary
 *   Update balance settles it, and so does discarding it: it is right.
 * - `dropped`: the server said it stored this phone's last upload and does not
 *   have it. For information: it is sent again.
 * For the last seven the phone keeps the copy it holds, if any. `older`,
 * `forked` and `missing` are only said of a vault that does not add up, or of
 * a cleared phone: a restored one that does is `set_aside`.
 */
/** `newer_app`: a phone's own work, or what may be that, in a form this app does not know. `missing_key`: no key for the key id it names. */
export type UnreadableWhy = "newer_app" | "missing_key";

export type Discarded = "done" | "not_listed" | "changed_since";

/**
 * What `discard` does with a record's issue.
 * - `takes_servers`: the server's copy counts, and what this phone's has more
 *   is set aside.
 * - `puts_back`: this phone's good copy goes over what the server has.
 * - `gives_up`: neither has a good copy, so the row is lost here. Another phone
 *   may still have it: the person should open the app there first, and it puts
 *   the row back whenever it wakes. Until then the account cannot be turned
 *   off the ordinary way (`period.owed`). The confirm has to say that balances
 *   may be off: nobody here can read what the row moved, so no account asks for
 *   its balance. When the leg of an expense of 100 is given up and the expense is
 *   deleted later, the 100 stays gone from the account and nothing lists it.
 * - `confirms`: the balance is right as it is.
 * - `refused`: it cannot be discarded; `discard` rejects with DiscardRefused.
 */
export type Discarding =
	| "takes_servers"
	| "puts_back"
	| "gives_up"
	| "confirms"
	| "refused";

export type RecordProblem =
	| "unreadable"
	| "altered"
	| "older"
	| "forked"
	| "missing"
	| "withheld"
	| "dropped";
export type Issue =
	| { id: string; kind: "refused"; action: Action; error: Refusal }
	| { id: string; kind: "overwritten"; action: Action; clashes: Clash[] }
	| { id: string; kind: "held"; action: Action }
	| {
			id: string;
			kind: "set_aside";
			at: string;
			rows: SetAsideRow[];
			/** The server was not restored: a period ended without this. */
			ended?: true;
			/** It can't be kept while the account is not protected, as it is more than one plain expense (plain-expense.ts): a file is all there is until then. */
			keeps?: "export";
	  }
	| {
			/** The account's record. */
			id: string;
			kind: "check_balance";
			account: { id: string; name: string };
			/** The budget it counts for, whose figures may be off too. */
			budget: { id: string; name: string } | null;
			/** `refused` while the account's own record has an issue, or the vault does not add up. */
			discarding: "confirms" | "refused";
			/** A print of what the account holds and of all that is in it, as listed. */
			seen: string;
	  }
	| {
			/** The id of the head. */
			id: string;
			kind: "unproven";
			discarding: "refused";
			mayLeave: true;
	  }
	| {
			id: string;
			kind: RecordProblem;
			table?: string;
			rowId?: string;
			/** Of an `unreadable` one. */
			why?: UnreadableWhy;
			/** Of every kind but `dropped`. */
			discarding?: Discarding;
			/** It is the head's: about the vault, and no record of the person. */
			isHead?: true;
			/**
			 * Of the head: nothing proves the records of this vault, or some are held
			 * back, so the person may
			 * also leave it, with an export or by turning protection off without the
			 * lost records, whatever else can be settled.
			 */
			mayLeave?: true;
	  };

/** One row the server lost, or lost a change of. */
export interface SetAsideRow {
	/** Tells the row from the others that are lost: the record's id in the vault it was lost from, or the row's own name when a period ended. Never to find it by: another key set gives it another id. */
	record: string;
	table: RecordModel;
	rowId: string;
	/** What the server lost: the row, a change of `columns`, or that it was deleted. */
	change: "added" | "edited" | "removed";
	/** The row as this phone had it; null when it was deleted. */
	mine: FullRow["row"] | null;
	/** The row as the server had it when the loss was found; null when it had none. */
	was: FullRow["row"] | null;
	columns?: string[];
	/** When the actions ran whose work is lost here, in order. */
	madeAt: string[];
	/**
	 * Nobody chose it: a Keep brought it along because a row of the choice names
	 * it, and the undo of that took it out again. Keeping the choice once more
	 * brings it along in the same way (undo-keep.ts).
	 */
	brought?: true;
	/**
	 * This phone's copy by its version and its content, and what that was made from
	 * that the server's had not seen (sealing.ts). Whoever keeps or discards the
	 * choice says it with the row, so no other phone asks again.
	 */
	seen?: readonly string[];
}

/** Fields two phones both changed, as the contract names them. The later change stays. A deleted row is `{deleted: true}`. */
export interface Clash {
	kept: "mine" | "theirs";
	mine: Record<string, unknown>;
	theirs: Record<string, unknown>;
}

/**
 * The key-value store of the actions: the only copy of an unsent write. It is
 * encrypted at rest under the phone's own key and not the account's, because it
 * is kept when the account's keys are wiped. A write that did not reach the disk
 * rejects. The app and a background task may both have it open.
 */
export interface DurableStore {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every key that starts with the prefix, in ascending order. */
	keys(prefix: string): Promise<string[]>;
	/**
	 * Sets the key to `to` only while it holds `from` (null: is not there), and
	 * answers whether it did. One atomic step across every opener of the store.
	 */
	swap(key: string, from: string | null, to: string): Promise<boolean>;
}

/**
 * Holds what the vault can give again. It holds the account's rows opened, so
 * the host must keep it encrypted at rest, as the actions are, and wipe it when
 * the session ends.
 */
export interface CacheStore {
	/** Every entry whose key starts with the prefix. */
	entries(prefix: string): Promise<[key: string, value: string][]>;
	/**
	 * All of the entries or none; null deletes. `turn`: the number of the lease
	 * the writer holds. The store keeps the highest one it has seen, reads,
	 * compares and writes in one transaction: with a lower one nothing is written
	 * and it rejects with LeaseLost, as the writer slept and another opener went
	 * on since. The kept turn is the store's own: `entries` never hands it out. A
	 * cleared cache takes the first one it is given.
	 * packages/device-sync/test/cache-contract.ts holds every store to this.
	 */
	commit(
		entries: Iterable<[key: string, value: string | null]>,
		turn: number,
	): Promise<void>;
}

/** The account's keys, as the key holder gives them. */
export interface Keys {
	sealWith: RecordKey;
	find(keyId: Uint8Array): Uint8Array | undefined;
	/** `rowIdKey` of the account key. */
	idKey: Uint8Array;
	/** `setSumKey` of the account key. */
	sumKey: Uint8Array;
	userId: string;
}

/** What device-sync needs from the host. One host serves one account. */
export interface Host {
	/** A refusal rejects with the problem's `status`, `code` and `data` (an ORPCError); anything without a status counts as no answer. */
	vault: {
		changes(q: { cursor?: string; limit?: number }): Promise<VaultChangesDto>;
		writes(w: VaultWritesDto): Promise<unknown>;
	};
	/** What the server says of protection now, and every receipt it has. */
	protection(): Promise<{ state: "ON" | "OFF"; receipts: readonly Receipt[] }>;
	/** Null while locked: no keys, or the server's key set is not the one this phone holds. Nothing is pulled, sent or dropped then. */
	keys(): Keys | null;
	crypto: Primitives;
	actions: DurableStore;
	cache: CacheStore;
	/**
	 * The name this phone counts its uploads under, once more, where no backup of
	 * the phone looks. A phone that was put back to its own backup has none there,
	 * or another one, and does not know what it sent since: it goes on under a new
	 * name then (naming.ts). For a phone whose stores are in its backups; without
	 * it the stores are taken at their word.
	 */
	name?: { get(): Promise<string | null>; set(name: string): Promise<void> };
	/** Plain data the server still owns: the person's own User row and shared rows, and every rate it prices with. */
	rows: {
		shared(): Promise<FullRow[]>;
		rates(): Promise<FullRow[]>;
	};
	handlers: Handlers;
	/** An empty database. It marks the budget of a book it is given as needing computing again: those marks are not synced. */
	newDb(): DeviceDb;
	/**
	 * Asked while a record cannot be read: what to change in the rows of `db` so
	 * that the handlers can read them without it. The changes are for one read
	 * and never kept. Without it a read may fail then.
	 */
	holdTogether?(db: DeviceDb): RowEdits;
	/** The zone the phone is in; an action keeps the one it was made in. */
	timeZone(): string;
	now(): number;
	sleep(ms: number): Promise<void>;
	/** `detail` is a code or a table name, never personal data. */
	warn(what: string, detail?: string): void;
}
