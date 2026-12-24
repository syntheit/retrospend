// The protected store: what a screen reads and writes on a protected account.
//
//   confirmed   the records pulled from the vault, loaded into one database
//   view        confirmed plus the pending actions run on top, in order
//
// The database always holds the view. `base` is the snapshot under it: rolling
// back to it gives the confirmed rows. An upload runs the pending actions again
// from `base`; `tip` is the snapshot after the ones it carries, and becomes the
// new base when the server has stored them.
//
// Every upload also writes the head record on the version this phone last saw,
// so an upload made over old rows is refused as a whole. The head names the
// last upload each phone got in, which settles an upload whose answer was lost.
import {
	isRecordModel,
	SEALED_COLUMNS,
} from "@retrospend/api-contract/protection-inventory";
import {
	canonicalJson,
	rowPrint,
	sealedSize,
	toBase64Url,
} from "@retrospend/crypto";
import {
	type Batch,
	type Entry,
	openActionLog,
	type Settled,
} from "./action-log";
import { editOf, fieldsNow, rebase } from "./edits";
import { type Held, openHeld, writable } from "./held";
import { fromVault, persist, VaultFailure } from "./network";
import {
	EMPTY_PLAN,
	fits,
	type Plan,
	planned,
	UNDO_TABLE,
	withChanges,
} from "./plan";
import { type Pulled, pullPages } from "./pull";
import {
	headId,
	openWire,
	type Payload,
	placeOf,
	recordId,
	sealWrite,
} from "./records";
import type {
	Clash,
	DeviceTx,
	FullRow,
	Host,
	Issue,
	Keys,
	Outcome,
	ProtectedStore,
	Refusal,
	RowChange,
	SyncResult,
} from "./types";

const refuse = (code: string, status: number): Outcome => ({
	ok: false,
	error: { code, status },
});
/** The keys are gone: also in the middle of a step, which then changes nothing. */
class Locked extends Error {}
const NOT_READY = refuse("not_ready", 503);
const TOO_LARGE: Refusal = { code: "too_large", status: 413 };

/** Rows many actions move at once. A handler's own checks guard them in an undo. */
const MOVED_TOGETHER = new Set([
	"AssetAccount",
	"AssetSnapshot",
	"BudgetBook",
	"MonthClose",
]);

interface Ran {
	outcome: Outcome;
	changes: RowChange[];
	clashes: Clash[];
}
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

	/** Plain rows the server still owns, as JSON lists: `plain:shared` and `plain:rates`. */
	const plain = new Map(await host.cache.entries("plain:"));
	let db = host.newDb();
	let base = db.begin();
	/** What the database holds: the view, or only good for a rollback to the confirmed rows, or nothing to rely on. */
	let state: "view" | "rows" | "none" = "none";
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

	// ── The database ────────────────────────────────────────────────────────

	const plainRows = (name: "shared" | "rates") =>
		JSON.parse(plain.get(`plain:${name}`) ?? "[]") as FullRow[];

	const rowOf = (record: Held | undefined): FullRow | null => {
		const place = record?.p && placeOf(record.p);
		return place && record.p?.row
			? {
					table: place.table,
					id: place.rowId,
					row: record.p.row as FullRow["row"],
				}
			: null;
	};

	/** Loads confirmed rows. One the database does not take is listed and does not keep the others out. */
	async function load(rows: ReadonlyMap<string, FullRow>) {
		try {
			db.load(rows.values());
		} catch {
			for (const [id, row] of rows)
				try {
					db.load([row]);
				} catch {
					const bad = "unreadable";
					const record = held.records.get(id) as Held;
					await held.commit(
						new Map([[id, { ...record, bad }]]),
						new Map([[id, record.aside === record.s ? null : bad]]),
					);
				}
		}
	}

	/** A new database with every confirmed row. */
	async function reload() {
		const shared = plainRows("shared");
		const at = new Map(shared.map((r) => [`${r.table}:${r.id}`, r]));
		const own = new Map<string, FullRow>();
		for (const [id, record] of held.records) {
			const row = rowOf(record);
			if (!row) continue;
			if (!Object.hasOwn(SEALED_COLUMNS, row.table)) own.set(id, row);
			else {
				// The person's own columns of a row that others see too.
				const whole = at.get(`${row.table}:${row.id}`);
				if (whole) own.set(id, { ...row, row: { ...whole.row, ...row.row } });
			}
		}
		db = host.newDb();
		db.load(plainRows("rates"));
		db.load(shared);
		await load(own);
		db.load([...log.undo].map(([id, row]) => ({ table: UNDO_TABLE, id, row })));
		base = db.begin();
		state = "rows";
	}

	/** Puts records whose content is new on top of the confirmed rows. */
	async function refresh(ids: readonly string[]) {
		const rows = new Map<string, FullRow>();
		for (const id of ids) {
			const row = rowOf(held.records.get(id));
			if (!row || Object.hasOwn(SEALED_COLUMNS, row.table)) return reload();
			rows.set(id, row);
		}
		state = "none";
		base.rollback();
		await load(rows);
		base = db.begin();
		state = "rows";
	}

	/** Back to the confirmed rows. */
	async function confirmed() {
		if (state === "none") return reload();
		base.rollback();
		base = db.begin();
		state = "rows";
	}

	// ── Running an action ───────────────────────────────────────────────────

	async function handle(
		call: {
			route: readonly string[];
			input: unknown;
			at: string;
			seed: string;
		},
		timeZone: string,
	): Promise<Outcome> {
		const { userId } = keys();
		try {
			return await host.handlers.run(db, { ...call, userId, timeZone });
		} catch (error) {
			host.warn(
				"A handler failed",
				`${call.route.join(".")} ${(error as Error | null)?.name}`,
			);
			return refuse("internal", 500);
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
	const targetOf = (
		undoes: NonNullable<Entry["undoes"]>,
		pass: ReadonlyMap<string, Outcome>,
	) => {
		const entry = log.entries.get(undoes.key);
		return pass.get(undoes.key) ?? entry?.sentOutcome ?? entry?.outcome;
	};
	function withNewestToken(
		input: unknown,
		undoes: Entry["undoes"],
		pass: ReadonlyMap<string, Outcome>,
	): unknown {
		const target = undoes && targetOf(undoes, pass);
		const value = target?.ok ? (target.value as Payload) : undefined;
		const token = undoes && value?.[undoes.token];
		return token ? { ...(input as object), token } : input;
	}

	/** Runs an action on the rows as they are; `pass` holds what the actions before it came to in this run. */
	async function run(
		entry: Omit<Entry, "n" | "outcome">,
		pass: ReadonlyMap<string, Outcome>,
	): Promise<Ran> {
		const { action, zone, base: seen, undoes, saw } = entry;
		let input = action.input;
		let clashes: Clash[] = [];
		const edit = editOf(action.route);
		if (edit && seen) {
			const now = await fieldsNow(edit, db, input, zone);
			if (now) ({ input, clashes } = rebase(edit, input, seen, now, action.at));
		}
		const target = undoes && targetOf(undoes, pass);
		if (target && !target.ok)
			return { outcome: target, changes: [], clashes: [] };
		input = withNewestToken(input, undoes, pass);
		const tx = db.begin();
		let outcome = await handle({ ...action, input }, zone);
		const changes = outcome.ok ? db.changesSince(tx) : [];
		if (
			undoes &&
			saw &&
			!pass.has(undoes.key) &&
			canonicalJson(saw) !== canonicalJson(prints(changes))
		)
			outcome = refuse("changed_since", 409);
		tx.commit();
		return { outcome, changes, clashes };
	}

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
		if (state === "view") return;
		await confirmed();
		const pass = new Map<string, Outcome>();
		for (const entry of log.pending()) {
			const tx = db.begin();
			const { outcome } = await run(entry, pass);
			pass.set(entry.action.key, outcome);
			if (outcome.ok) tx.commit();
			else tx.rollback();
		}
		state = "view";
	}

	// ── Reading and writing ─────────────────────────────────────────────────

	/** A step for a screen. It needs the keys and the rows. */
	const answer = (work: () => Promise<Outcome>): Promise<Outcome> =>
		step(work).catch((error) => {
			if (error instanceof Locked) return refuse("locked", 423);
			throw error;
		});
	/** Makes the database hold the view, or says why it cannot. */
	async function open(): Promise<Outcome | null> {
		keys();
		if (!held.feed().complete || !plain.has("plain:shared")) return NOT_READY;
		await settleKnown();
		await ensureView();
		return null;
	}

	const read: ProtectedStore["read"] = (call) =>
		answer(async () => {
			const closed = await open();
			if (closed) return closed;
			const tx = db.begin();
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
				tx.rollback();
			}
		});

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

	async function perform(made: Omit<Entry, "n" | "outcome">): Promise<Outcome> {
		const { action } = made;
		const tx = db.begin();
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
				tx.commit();
				changed();
			} else tx.rollback();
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
			const now = edit && (await fieldsNow(edit, db, action.input, zone));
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
			state = "none";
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
		let rows: string[] = [];
		if (wires.length > 0 || seen || !held.feed().complete) {
			const ids = await held.takeIn(
				wires,
				(wire) => openWire(p, keys(), wire),
				{ cursor, complete },
				seen,
			);
			rows = ids.filter((changedId) => changedId !== id);
			const now = head()?.v ?? 0;
			if (now > log.headMark()) await log.markHead(now);
		}
		if (!complete) return rows.length;
		await settleKnown();
		if (rows.length > 0) {
			if (state === "none") await reload();
			else await refresh(rows);
			changed();
		}
		return rows.length;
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
		if (pending.length === 0 && again.length === 0) return null;
		await confirmed();
		const room = headBytes();
		let plan = EMPTY_PLAN;
		let tip: DeviceTx | null = null;
		// Copies the person asked to send go alone: they are rows as they are.
		for (const [id, h] of again) {
			const writes = new Map(plan.writes).set(id, planned(h.p as Payload));
			if (fits({ ...plan, writes }, room)) plan = { ...plan, writes };
		}
		if (again.length > 0 || !writable(head())) tip = db.begin();
		const pass = new Map<string, Outcome>();
		const settles: Settled[] = [];
		for (const entry of pending) {
			const { key } = entry.action;
			let tx = db.begin();
			let ran = await run(entry, pass);
			let error = ran.outcome.ok ? null : ran.outcome.error;
			if (!tip && !error) {
				const next = added(plan, ran.changes);
				if ("code" in next) error = next;
				else if (fits(next, room)) plan = next;
				else if (plan.writes.size === 0) error = TOO_LARGE;
				else {
					// The next upload starts here; what is left only fills the view.
					tx.rollback();
					tip = db.begin();
					tx = db.begin();
					ran = await run(entry, pass);
					error = ran.outcome.ok ? null : ran.outcome.error;
				}
			}
			const undone =
				isUndone(key) ||
				(entry.undoes !== undefined &&
					targetOf(entry.undoes, pass)?.ok === false);
			pass.set(key, error ? { ok: false, error } : ran.outcome);
			if (error) tx.rollback();
			else tx.commit();
			if (!tip) settles.push(settledAs(entry, error, ran, undone));
		}
		tip ??= db.begin();
		state = "view";
		const undo = [...plan.undo];
		if (plan.writes.size === 0) {
			// Nothing for the server: undone, refused or already done.
			base = tip;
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
		state = "none";
		await held.commit(
			stored,
			new Map([...stored.keys()].map((id) => [id, null])),
		);
		base = tip;
		state = "view";
		await log.markHead(headVersion);
		await settle(batch);
	}

	async function pullPlain() {
		const known = plainRows("rates");
		const since = known.reduce<string | undefined>((max, { row }) => {
			const at = row.updatedAt as string;
			return max === undefined || at > max ? at : max;
		}, undefined);
		const shared = await fromVault(() => host.rows.shared());
		const newer = await fromVault(() => host.rows.rates(since));
		const rates = new Map([...known, ...newer].map((r) => [r.id, r]));
		const next = JSON.stringify(shared);
		if (next === plain.get("plain:shared") && newer.length === 0) return;
		await step(async () => {
			const entries: [string, string][] = [
				["plain:shared", next],
				["plain:rates", JSON.stringify([...rates.values()])],
			];
			await host.cache.commit(entries);
			for (const [key, value] of entries) plain.set(key, value);
			state = "none";
		});
		changed();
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
					return prepare();
				});
				if (!upload) return false;
				await fromVault(() => host.vault.writes({ writes: upload.writes }));
				await step(() => accept(upload));
				return true;
			});
		} catch (error) {
			if (error instanceof Locked) return result("locked");
			if (!(error instanceof VaultFailure)) throw error;
			host.warn("Sync stopped", error.code ?? String(error.status));
			const stale = error.code === "protection_keys_missing";
			return result(stale ? "locked" : "offline");
		}
		return result("ok");
	}

	let syncing: Promise<SyncResult> | null = null;
	const sync = () => {
		syncing ??= syncOnce().finally(() => {
			syncing = null;
		});
		return syncing;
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
			if (!next) state = "none";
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
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
