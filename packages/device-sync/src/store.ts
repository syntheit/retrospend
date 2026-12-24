// The protected store: what a screen reads and writes on a protected account.
//
//   confirmed   the records pulled from the vault
//   view        confirmed plus the pending actions run on top, in order
//
// The database holds the view, over a snapshot of the confirmed rows (rows.ts).
// An upload runs the pending actions again from there; `tip` is the snapshot
// after the ones it carries, which are confirmed when the server has stored
// them.
//
// Every upload also writes the head record on the version this phone last saw,
// so an upload made over old rows is refused as a whole. The head names the
// last upload each phone got in, which settles an upload whose answer was lost.
import { sealedSize, toBase64Url } from "@retrospend/crypto";
import {
	type Batch,
	type Entry,
	openActionLog,
	type Settled,
} from "./action-log";
import { editOf, fieldsNow } from "./edits";
import { type Held, openHeld, writable } from "./held";
import { fromVault, persist, VaultFailure } from "./network";
import { EMPTY_PLAN, fits, type Plan, planned, withChanges } from "./plan";
import { type Pulled, pullPages } from "./pull";
import { headId, openWire, type Payload, recordId, sealWrite } from "./records";
import { openRows } from "./rows";
import { BrokenRun, createRunner, type Ran, refuse } from "./runner";
import type {
	DeviceTx,
	Host,
	Issue,
	Keys,
	Outcome,
	ProtectedStore,
	Refusal,
	RowChange,
	SyncResult,
} from "./types";

/** The keys are gone: also in the middle of a step, which then changes nothing. */
class Locked extends Error {}
const NOT_READY = refuse("not_ready", 503);
const TOO_LARGE: Refusal = { code: "too_large", status: 413 };

interface Upload {
	batch: Batch;
	writes: ReturnType<typeof sealWrite>[];
	stored: Map<string, Held>;
	tip: DeviceTx;
	headVersion: number;
}

export async function openProtectedStore(host: Host): Promise<ProtectedStore> {
	const p = host.crypto;
	const newName = () => toBase64Url(p.randomBytes(16));
	const log = await openActionLog(host.actions, host.now(), newName);
	const held = await openHeld(host.cache);
	const listeners = new Set<() => void>();
	const changed = () => {
		for (const listener of listeners) listener();
	};

	const rows = await openRows(host, held, log);
	const {
		handle,
		allowAgain,
		prints,
		targetOf,
		withNewestToken,
		undoneBy,
		run,
	} = createRunner(host, rows, log, () => keys().userId);
	/** Actions the server was found to hold since the app started. */
	let sent = 0;

	// One step at a time: a handler is asynchronous and the database is one.
	let queue: Promise<unknown> = Promise.resolve();
	function step<T>(work: () => Promise<T>): Promise<T> {
		const mine = queue.then(work);
		queue = mine.catch(() => undefined);
		return mine;
	}

	/**
	 * Asked for at each use, never held across an await: when a session ends
	 * the key holder zeroes the keys, and nothing may be named or sealed with
	 * what is left of them. What is stored on the phone never needs them.
	 */
	function keys(): Keys {
		const now = host.keys();
		if (!now) throw new Locked();
		return now;
	}
	const head = (): Held | undefined => held.records.get(headId(p, keys()));
	const headPayload = (batch: string): Payload => {
		const last = head()?.p;
		const phones = last?.phones as Payload | undefined;
		return { ...last, phones: { ...phones, [log.phone]: batch } };
	};

	const added = (plan: Plan, changes: readonly RowChange[]) =>
		withChanges(
			plan,
			changes,
			(table, rowId) => recordId(p, keys(), table, rowId),
			held.records,
		);
	const headBytes = () => sealedSize(headPayload(newName()));

	/** Runs the pending actions on top of the confirmed rows, unless that is what the database holds. */
	async function ensureView() {
		if (rows.isView()) return;
		await rows.confirmed();
		const pass = new Map<string, Outcome>();
		for (const entry of log.pending()) {
			const tx = rows.begin();
			const { outcome } = await run(entry, pass);
			pass.set(entry.action.key, outcome);
			if (outcome.ok) rows.commit(tx);
			else rows.rollback(tx);
		}
		rows.viewBuilt();
	}

	// ── Reading and writing ─────────────────────────────────────────────────

	/** Starts over, on a new database, when a stored action broke off: it is refused the next time. */
	async function startingOver<T>(work: () => Promise<T>): Promise<T> {
		for (;;)
			try {
				return await work();
			} catch (error) {
				const again =
					error instanceof BrokenRun &&
					log.pending().some((entry) => entry.action.key === error.action);
				if (!again) throw error;
			}
	}

	/** A step for a screen. It needs the keys and the rows. */
	const answer = (work: () => Promise<Outcome>): Promise<Outcome> =>
		step(() => startingOver(work)).catch((error) => {
			if (error instanceof Locked) return refuse("locked", 423);
			if (error instanceof BrokenRun) return refuse("internal", 500);
			throw error;
		});
	/**
	 * Makes the database hold the view, or says why it cannot. A vault without a
	 * head is not an empty account: the feed is behind, or the server hides it.
	 */
	async function open(): Promise<Outcome | null> {
		keys();
		if (!held.feed().complete || !head() || !rows.hasShared()) return NOT_READY;
		await settleKnown();
		await ensureView();
		return null;
	}

	const read: ProtectedStore["read"] = (call) =>
		answer(async () => {
			const closed = await open();
			if (closed) return closed;
			const tx = rows.begin();
			try {
				const at = new Date(host.now()).toISOString();
				const undoes = undoneBy(call.input);
				const input = withNewestToken(call.input, undoes, new Map());
				const seed = toBase64Url(p.randomBytes(32));
				return await handle(
					{ route: call.route, input, at, seed },
					host.timeZone(),
				);
			} finally {
				rows.rollback(tx);
			}
		});

	async function perform(made: Omit<Entry, "n" | "outcome">): Promise<Outcome> {
		const { action } = made;
		allowAgain(action.key);
		const tx = rows.begin();
		let kept = false;
		try {
			const { outcome, changes } = await run(made, new Map());
			if (!outcome.ok) return outcome;
			const plan = added(EMPTY_PLAN, changes);
			if ("code" in plan) return { ok: false, error: plan };
			if (!fits(plan, headBytes())) return { ok: false, error: TOO_LARGE };
			// Work the phone found already done.
			if (action.job && plan.writes.size === 0) return outcome;
			const saw = made.undoes ? (made.saw ?? prints(changes)) : undefined;
			await log.add({ ...made, ...(saw ? { saw } : {}), outcome });
			kept = true;
			return outcome;
		} finally {
			if (kept) {
				rows.commit(tx);
				changed();
			} else rows.rollback(tx);
		}
	}

	const write: ProtectedStore["write"] = (action) =>
		answer(async () => {
			const known = log.entries.get(action.key);
			if (known) return known.outcome;
			const issue = log.issues.get(action.key);
			if (issue?.kind === "refused") return { ok: false, error: issue.error };
			const closed = await open();
			if (closed) return closed;
			const zone = host.timeZone();
			const edit = editOf(action.route);
			const now =
				edit && (await fieldsNow(edit, rows.db(), action.input, zone));
			const undoes = undoneBy(action.input);
			return perform({
				action,
				zone,
				...(now ? { base: now.fields } : {}),
				...(undoes ? { undoes } : {}),
			});
		});

	// ── Settling ────────────────────────────────────────────────────────────

	async function settle(batch: Batch) {
		sent += await log.settle(batch, host.now());
		changed();
	}

	/** Settles every upload the head record speaks about: stored, or never to be. */
	async function settleKnown() {
		if (log.batches.size === 0) return;
		const last = head();
		const mine = (last?.p?.phones as Payload | undefined)?.[log.phone];
		const stored = log.batches.get(String(mine));
		if (stored) {
			// Its undo copies are not in the database.
			rows.forget();
			await settle(stored);
		}
		for (const batch of [...log.batches.values()])
			if (last && last.s !== batch.base) await log.forget(batch.id);
	}

	// ── Sync ────────────────────────────────────────────────────────────────

	/** Takes in pulled pages; answers how many rows have new content. */
	async function takeIn(
		{ wires, cursor, seen }: Pulled,
		complete: boolean,
	): Promise<number> {
		const id = headId(p, keys());
		// The mark outlives the cache: a wiped cache cannot be shown an old vault.
		if (!held.records.has(id) && log.headMark() > 0)
			await held.commit(new Map([[id, { v: log.headMark(), s: 0, p: null }]]));
		let ids: string[] = [];
		if (wires.length > 0 || seen || !held.feed().complete) {
			const taken = await held.takeIn(
				wires,
				(wire) => openWire(p, keys(), wire),
				{ cursor, complete },
				seen,
			);
			ids = taken.filter((changedId) => changedId !== id);
			const now = head()?.v ?? 0;
			if (now > log.headMark()) await log.markHead(now);
		}
		if (!complete) return ids.length;
		await settleKnown();
		if (ids.length > 0) {
			await rows.refresh(ids);
			changed();
		}
		return ids.length;
	}

	const settledAs = (
		entry: Entry,
		error: Refusal | null,
		{ outcome, clashes }: Ran,
		undone: boolean,
	): Settled => {
		const { action } = entry;
		const { key } = action;
		if (!error)
			return clashes.length > 0
				? {
						key,
						outcome,
						issue: { id: key, kind: "overwritten", action, clashes },
					}
				: { key, outcome };
		if (action.job) host.warn("A job had nothing to do", error.code);
		return action.job || undone
			? { key }
			: { key, issue: { id: key, kind: "refused", action, error, entry } };
	};

	/** Whether a later pending action took this one back. */
	const isUndone = (key: string): boolean =>
		log.pending().some((u) => u.undoes?.key === key && !isUndone(u.action.key));

	/**
	 * Runs the pending actions again over the confirmed rows and gathers what
	 * fits in one upload, whole actions only and in order. Null when there is
	 * nothing to send.
	 */
	async function prepare(): Promise<Upload | null> {
		const pending = log.pending();
		const again = [...held.records].filter(([, h]) => h.send && h.p);
		if (!head() || (pending.length === 0 && again.length === 0)) return null;
		await rows.confirmed();
		const room = headBytes();
		let plan = EMPTY_PLAN;
		let tip: DeviceTx | null = null;
		// Copies the person asked to send go alone: they are rows as they are.
		for (const [id, h] of again) {
			const writes = new Map(plan.writes).set(id, planned(h.p as Payload));
			if (fits({ ...plan, writes }, room)) plan = { ...plan, writes };
		}
		if (again.length > 0 || !writable(head())) tip = rows.begin();
		const pass = new Map<string, Outcome>();
		const settles: Settled[] = [];
		for (const entry of pending) {
			const { key } = entry.action;
			let tx = rows.begin();
			let ran = await run(entry, pass);
			let error = ran.outcome.ok ? null : ran.outcome.error;
			if (!tip && !error) {
				const next = added(plan, ran.changes);
				if ("code" in next) error = next;
				else if (fits(next, room)) plan = next;
				else if (plan.writes.size === 0) error = TOO_LARGE;
				else {
					// The next upload starts here; what is left only fills the view.
					rows.rollback(tx);
					tip = rows.begin();
					tx = rows.begin();
					ran = await run(entry, pass);
					error = ran.outcome.ok ? null : ran.outcome.error;
				}
			}
			const undone =
				isUndone(key) ||
				(entry.undoes !== undefined &&
					targetOf(entry.undoes, pass)?.ok === false);
			pass.set(key, error ? { ok: false, error } : ran.outcome);
			if (error) rows.rollback(tx);
			else rows.commit(tx);
			if (!tip) settles.push(settledAs(entry, error, ran, undone));
		}
		tip ??= rows.begin();
		rows.viewBuilt();
		const undo = [...plan.undo];
		if (plan.writes.size === 0) {
			// Nothing for the server: undone, refused or already done.
			rows.confirm(tip);
			if (settles.length > 0) await settle({ id: "", base: 0, settles, undo });
			return null;
		}
		const id = newName();
		const writes = new Map(plan.writes).set(
			headId(p, keys()),
			planned(headPayload(id)),
		);
		const stored = new Map<string, Held>();
		const sealed = [...writes].map(([recordId, { payload }]) => {
			const from = held.records.get(recordId)?.s ?? 0;
			stored.set(recordId, { v: from + 1, s: from + 1, p: payload });
			return sealWrite(p, keys(), recordId, from, payload);
		});
		const headBase = head()?.s ?? 0;
		const batch = { id, base: headBase, settles, undo };
		await log.sending(batch);
		return { batch, writes: sealed, stored, tip, headVersion: headBase + 1 };
	}

	async function accept({ batch, stored, tip, headVersion }: Upload) {
		// The head goes in with the rows, so a crash from here on settles by it.
		rows.forget();
		await held.commit(
			stored,
			new Map([...stored.keys()].map((id) => [id, null])),
		);
		rows.confirm(tip);
		await log.markHead(headVersion);
		await settle(batch);
	}

	/** The rows the server still owns, and rates newer than the last one held. */
	async function pullPlain() {
		const since = rows
			.plainRows("rates")
			.map(({ row }) => String(row.updatedAt))
			.sort()
			.at(-1);
		const shared = await fromVault(() => host.rows.shared());
		const newer = await fromVault(() => host.rows.rates(since));
		if (await step(() => rows.keepPlain(shared, newer))) changed();
	}

	async function syncOnce(): Promise<SyncResult> {
		const sentBefore = sent;
		let pulled = 0;
		const result = (status: SyncResult["status"]): SyncResult => ({
			pulled,
			sent: sent - sentBefore,
			issues: held.problems.size + log.issues.size,
			status,
		});
		try {
			keys();
			await pullPlain();
			await persist(host, async () => {
				keys();
				const { cursor, complete } = held.feed();
				const store = (page: Pulled) =>
					step(async () => {
						pulled += await takeIn(page, false);
					});
				const pages = await pullPages(
					host,
					cursor,
					complete ? undefined : store,
				);
				const upload = await step(async () => {
					pulled += await takeIn(pages, true);
					return startingOver(prepare);
				});
				if (!upload) return false;
				await fromVault(() => host.vault.writes({ writes: upload.writes }));
				await step(() => accept(upload));
				return true;
			});
		} catch (error) {
			if (!(error instanceof VaultFailure)) {
				// A step stopped midway: records may be in that the rows lack.
				await step(async () => rows.forget());
				if (error instanceof Locked) return result("locked");
				throw error;
			}
			// Conflicts that a pull does not explain: a version is known wrong.
			if (error.conflict)
				await step(() =>
					held.commit(new Map(), new Map(), {
						complete: held.feed().complete,
					}),
				);
			host.warn("Sync stopped", error.code ?? String(error.status));
			const stale = error.code === "protection_keys_missing";
			return result(stale ? "locked" : "offline");
		}
		return result("ok");
	}

	let syncing: Promise<SyncResult> | null = null;
	let next: Promise<SyncResult> | null = null;
	const start = () => {
		syncing = syncOnce().finally(() => {
			syncing = null;
		});
		return syncing;
	};
	/** One runs at a time; everyone who asks meanwhile shares the one after it. */
	const sync = () => {
		if (!syncing && !next) return start();
		next ??= (syncing ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => {
				next = null;
				return start();
			});
		return next;
	};

	// ── Issues ──────────────────────────────────────────────────────────────

	/** Changes a held record between two syncs: a sync holds versions across a call. */
	async function between(
		id: string,
		next: Held | null,
		{ pullAgain, listed }: { pullAgain: boolean; listed: boolean },
	) {
		await syncing?.catch(() => undefined);
		await step(async () => {
			const isHead = !next && id === headId(p, keys());
			await held.commit(
				new Map([[id, next]]),
				listed ? new Map() : new Map([[id, null]]),
				pullAgain ? { complete: held.feed().complete } : held.feed(),
			);
			if (isHead) await log.markHead(0);
			if (!next) rows.forget();
		});
		changed();
	}
	/** The server has a version this phone could not take in and may never have seen. */
	const cannotRead = (issue: Issue) =>
		issue.kind === "unreadable" || issue.kind === "altered";

	const retry: ProtectedStore["retry"] = async (id) => {
		const problem = held.problems.get(id);
		const record = held.records.get(id);
		if (problem && record) {
			if (cannotRead(problem))
				await between(id, record, { pullAgain: true, listed: true });
			else
				await between(
					id,
					{ ...record, send: true },
					{ pullAgain: false, listed: true },
				);
			return { ok: true, value: null };
		}
		return answer(async () => {
			const issue = log.issues.get(id);
			if (!issue) return refuse("not_found", 404);
			if (issue.kind !== "refused") {
				await log.dropIssue(id);
				return { ok: true, value: null };
			}
			let outcome = log.entries.get(id)?.outcome;
			if (!outcome) {
				const closed = await open();
				if (closed) return closed;
				const made = issue.entry ?? {
					action: issue.action,
					zone: host.timeZone(),
				};
				outcome = await perform(made);
			}
			if (outcome.ok) await log.dropIssue(id);
			return outcome;
		});
	};

	const discard: ProtectedStore["discard"] = async (id) => {
		const problem = held.problems.get(id);
		const record = held.records.get(id);
		if (!problem || !record) {
			await step(() => log.dropIssue(id));
			return changed();
		}
		// An unreadable version is set aside; else the server's copy is taken.
		if (cannotRead(problem))
			await between(
				id,
				{ ...record, aside: record.s },
				{ pullAgain: false, listed: false },
			);
		else await between(id, null, { pullAgain: true, listed: false });
	};

	return {
		read,
		write,
		sync,
		issues: async () => [...held.problems.values(), ...log.issues.values()],
		retry,
		discard,
		notes: log.notes,
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
