// Pulling, replaying and uploading.
//
// An upload runs the pending actions again over the confirmed rows; `tip` is
// the snapshot after the ones it carries, which are confirmed when the server
// has stored them. It also writes the head record on the version this phone last
// saw, so an upload made over old rows is refused as a whole. The head names the
// last upload each phone got in, and carries a checksum of every record.
//
// The server's answers are not proof. What an upload came to is decided only by
// a head this phone opened: it is stored when the head names it, and never will
// be when the head is past the version it was made on and does not. Until such
// a head was seen, it stays in doubt.
import { sealedSize } from "@retrospend/crypto";
import type { Batch, Entry, LastSent, Settled } from "./action-log";
import type { Core } from "./core";
import { Locked } from "./core";
import { type Held, writable } from "./held";
import { LeaseLost } from "./lease";
import { fromVault, persist, VaultFailure, waitAfter } from "./network";
import { EMPTY_PLAN, fits, planned } from "./plan";
import { type Pulled, pullPages } from "./pull";
import { openWire, type Payload, sealWrite } from "./records";
import { newPass, type Ran } from "./runner";
import type { DeviceTx, Refusal, SyncResult } from "./types";

/** Pulls made again, with a wait, before the feed is taken as it is. */
const MAX_DOUBTS = 4;
export const TOO_LARGE: Refusal = { code: "too_large", status: 413 };

interface Upload {
	batch: Batch;
	writes: ReturnType<typeof sealWrite>[];
	stored: Map<string, Held>;
	tip: DeviceTx;
	headVersion: number;
}

export function createSync(core: Core) {
	const { host, p, log, held, rows, runner, checksum, keys, idOfHead } = core;
	/** Actions the server was found to hold since the app started. */
	let sent = 0;

	/** A step that changes a store: only while no other opener took over. */
	const hold = <T>(work: () => Promise<T>): Promise<T> =>
		core.step(async () => {
			await core.lease.renew();
			return work();
		});

	const headPayload = (
		batch: string,
		writes: Iterable<{ id: string; baseVersion: number }>,
	): Payload => {
		const last = core.head()?.p;
		const phones = last?.phones as Payload | undefined;
		return {
			...last,
			phones: { ...phones, [log.phone()]: batch },
			sum: checksum.after(writes),
		};
	};
	const headBytes = () => sealedSize(headPayload(core.newName(), []));

	// ── What the server has ─────────────────────────────────────────────────

	async function settle(batch: Batch) {
		sent += await log.settle(batch, host.now());
		core.changed();
	}

	/** Settles every upload a head speaks about: stored, or never to be. */
	async function settleKnown() {
		const stored = core.storedBatch();
		if (stored) {
			// Its undo copies are not in the database.
			rows.forget();
			await settle(stored);
		}
		const given = held.feed().head;
		for (const batch of [...log.batches.values()])
			if (given && given.version > batch.base) await log.forget(batch.id);
	}

	/** The last upload the server said it stored, and has not shown yet. */
	function unshown(): LastSent | null {
		const last = log.last();
		const given = held.feed().head;
		const shown = (given?.payload.phones as Payload | undefined)?.[log.phone()];
		return last && shown !== last.id ? last : null;
	}
	/**
	 * Every upload writes the head, so a pull that gives records without it is
	 * not up to date: the feed holds back what was written since the oldest open
	 * transaction. Nothing is missing or withheld yet.
	 */
	function isBehind({ ids, whole }: Pulled): boolean {
		const stored = !held.feed().complete && held.records.has(idOfHead());
		return (whole || ids.size > 0) && !ids.has(idOfHead()) && !stored;
	}
	/**
	 * The server showed a head that does not name the upload it said it stored.
	 * When only that one is gone it is sent again; after a restore that lost more,
	 * the person decides over the records that are listed.
	 */
	async function answerDropped(last: LastSent) {
		const given = held.feed().head;
		if (!given) return;
		if (given.version >= last.base)
			await log.list({ id: `dropped:${last.id}`, kind: "dropped" });
		if (given.version === last.base) {
			const again = new Map<string, Held>();
			for (const [id, { version }] of Object.entries(last.wrote)) {
				const record = held.records.get(id);
				if (record?.v === version && record.s === version - 1)
					again.set(id, { ...record, send: true });
			}
			await held.commit(
				again,
				new Map([...again.keys()].map((id) => [id, null])),
			);
		}
		await log.setLast(null);
		core.changed();
	}

	const listsWithheld = () =>
		held.problems.get(idOfHead())?.kind === "withheld";
	/** Lists, or takes back, that the records are not the ones the head speaks of. */
	async function tellWithheld() {
		const whole = checksum.fits();
		if (whole === !listsWithheld()) return;
		const found = whole ? null : "withheld";
		await held.commit(new Map(), new Map([[idOfHead(), found]]));
		core.changed();
	}

	/** Takes in pulled pages; answers how many rows have new content. */
	async function takeIn(
		{ wires, cursor, ids: seen, whole }: Pulled,
		complete: boolean,
	): Promise<number> {
		const id = idOfHead();
		let ids: string[] = [];
		if (wires.length > 0 || whole || !held.feed().complete) {
			const last = log.last();
			const taken = await held.takeIn(
				wires,
				(wire) => openWire(p, keys(), wire),
				{ cursor, complete },
				whole ? seen : null,
				{
					id,
					mark: log.vault()?.mark ?? 0,
					uploadIn: (payload) => {
						const named = (payload.phones as Payload | undefined)?.[
							log.phone()
						];
						return named === last?.id
							? (last ?? undefined)
							: log.batches.get(String(named));
					},
					print: core.print,
				},
			);
			ids = taken.filter((changedId) => changedId !== id);
			const now = core.head();
			if (now?.p && now.v !== log.vault()?.mark)
				await log.setVault({ head: id, mark: now.v });
		}
		if (!complete) return ids.length;
		await settleKnown();
		if (ids.length > 0) {
			rows.refresh(ids);
			await listRefused();
			core.changed();
		}
		return ids.length;
	}

	/** Lists the records the database did not take. */
	async function listRefused() {
		const bad = new Map<string, Held>();
		for (const id of rows.refused) {
			const record = held.records.get(id);
			if (record && !record.bad) bad.set(id, { ...record, bad: "unreadable" });
		}
		if (bad.size > 0)
			await held.commit(
				bad,
				new Map(
					[...bad].map(([id, r]) => [
						id,
						r.aside === r.s ? null : "unreadable",
					]),
				),
			);
	}

	// ── What the phone sends ────────────────────────────────────────────────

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
		await log.catchUp();
		const pending = log.pending();
		const again = [...held.records].filter(([, h]) => h.send && h.p);
		if (pending.length === 0 && again.length === 0) return null;
		rows.confirmed();
		const room = headBytes();
		let plan = EMPTY_PLAN;
		let tip: DeviceTx | null = null;
		// Copies to send again go alone: they are rows as they are.
		for (const [id, h] of again) {
			const writes = new Map(plan.writes).set(id, planned(h.p as Payload));
			if (fits({ ...plan, writes }, room)) plan = { ...plan, writes };
		}
		if (again.length > 0 || !writable(core.head())) tip = rows.begin();
		const pass = newPass();
		const settles: Settled[] = [];
		for (const entry of pending) {
			const { key } = entry.action;
			let tx = rows.begin();
			let ran = await runner.run(entry, pass);
			let error = ran.outcome.ok ? null : ran.outcome.error;
			if (!tip && !error) {
				const next = core.added(plan, ran.changes, ran.times);
				if ("code" in next) error = next;
				else if (fits(next, room)) plan = next;
				else if (plan.writes.size === 0) error = TOO_LARGE;
				else {
					// The next upload starts here; what is left only fills the view.
					rows.rollback(tx);
					tip = rows.begin();
					tx = rows.begin();
					ran = await runner.run(entry, pass);
					error = ran.outcome.ok ? null : ran.outcome.error;
				}
			}
			const undone =
				isUndone(key) ||
				(entry.undoes !== undefined &&
					runner.targetOf(entry.undoes, pass)?.ok === false);
			if (error) ran = { ...ran, outcome: { ok: false, error } };
			core.keep(pass, key, ran, tx);
			// Refused, and perhaps stored already: a head has to say so first.
			if (!tip && !(error && log.inDoubt(key)))
				settles.push(settledAs(entry, error, ran, undone));
		}
		tip ??= rows.begin();
		core.viewRan(pending.at(-1)?.n ?? 0);
		rows.viewBuilt();
		const undo = [...plan.undo];
		if (plan.writes.size === 0) {
			// Nothing for the server: undone, refused or already done.
			rows.confirm(tip);
			if (settles.length > 0)
				await settle({ id: "", base: 0, wrote: {}, settles, undo });
			return null;
		}
		const id = core.newName();
		const at = idOfHead();
		const baseOf = (recordId: string) => held.records.get(recordId)?.s ?? 0;
		const versions = [...plan.writes.keys()]
			.filter((recordId) => recordId !== at)
			.map((recordId) => ({ id: recordId, baseVersion: baseOf(recordId) }));
		const writes = new Map(plan.writes).set(
			at,
			planned(headPayload(id, versions)),
		);
		const stored = new Map<string, Held>();
		const wrote: Batch["wrote"] = {};
		const sealed = [...writes].map(([recordId, { payload }]) => {
			const from = baseOf(recordId);
			stored.set(recordId, { v: from + 1, s: from + 1, p: payload });
			wrote[recordId] = { version: from + 1, print: core.print(payload) };
			return sealWrite(p, keys(), recordId, from, payload);
		});
		const batch = { id, base: baseOf(at), wrote, settles, undo };
		await log.sending(batch);
		return { batch, writes: sealed, stored, tip, headVersion: batch.base + 1 };
	}

	async function accept({ batch, stored, tip, headVersion }: Upload) {
		// The head goes in with the rows, so a crash from here on settles by it.
		await held.commit(
			stored,
			new Map([...stored.keys()].map((id) => [id, null])),
		);
		rows.confirm(tip);
		await log.setVault({ head: idOfHead(), mark: headVersion });
		await log.setLast({ id: batch.id, base: batch.base, wrote: batch.wrote });
		await settle(batch);
	}

	// ── One sync ────────────────────────────────────────────────────────────

	/** Another key set has another vault: its records, marks and uploads start empty. The actions stay. */
	async function bindVault() {
		const id = idOfHead();
		if ((held.feed().vault ?? id) !== id) {
			await held.bind(id);
			rows.forget();
		}
		if (log.vault()?.head === id) return;
		for (const batch of [...log.batches.values()]) await log.forget(batch.id);
		await log.setLast(null);
		await log.setVault({ head: id, mark: 0 });
	}

	/**
	 * The rows the server still owns. Other rates wait until nothing is pending
	 * (answers whether they do): a pending action runs again at every upload,
	 * and a foreign value it froze must come out as the person saw it.
	 */
	async function pullPlain(): Promise<boolean> {
		const wait =
			rows.plainRows("rates").length > 0 && log.pending().length > 0;
		const shared = await fromVault(() => host.rows.shared());
		const rates = wait ? null : await fromVault(() => host.rows.rates());
		if (await hold(() => rows.keepPlain(shared, rates))) core.changed();
		return wait;
	}

	async function run(
		count: (pulled: number) => void,
	): Promise<"ok" | "syncing"> {
		await hold(bindVault);
		const ratesWait = await pullPlain();
		let doubts = 0;
		let behind = false;
		await persist(host, async () => {
			const { cursor, complete } = held.feed();
			const store = (page: Pulled) =>
				hold(async () => count(await takeIn(page, false)));
			const pages = await pullPages(host, cursor, complete ? undefined : store);
			const next = await hold(async (): Promise<Upload | null | "again"> => {
				const mayDoubt = doubts < MAX_DOUBTS;
				/** Pull once more; the last time over the whole vault. */
				const again = async (whole: boolean) => {
					doubts++;
					if (whole || doubts === MAX_DOUBTS) await held.startOver();
					return "again" as const;
				};
				if (isBehind(pages)) {
					behind = true;
					return mayDoubt ? again(false) : null;
				}
				const accused = listsWithheld();
				count(await takeIn(pages, true));
				const last = unshown();
				if (last && pages.ids.has(idOfHead())) {
					if (!pages.whole && mayDoubt) return again(true);
					await answerDropped(last);
				} else if (!last && log.last()) await log.setLast(null);
				// Before the server is accused: everything once more.
				if (!accused && mayDoubt && !checksum.fits()) return again(true);
				await tellWithheld();
				behind = !core.ready();
				if (behind) return null;
				const upload = await runner.startingOver(prepare);
				if (upload || !unshown()) return upload;
				behind = true;
				return mayDoubt ? again(false) : null;
			});
			if (next === "again") {
				await host.sleep(waitAfter(doubts));
				return true;
			}
			if (!next) return false;
			await fromVault(() => host.vault.writes({ writes: next.writes }));
			await hold(() => accept(next));
			return true;
		});
		if (ratesWait) await pullPlain();
		return behind ? "syncing" : "ok";
	}

	async function once(): Promise<SyncResult> {
		const before = sent;
		let pulled = 0;
		const result = (status: SyncResult["status"]): SyncResult => ({
			pulled,
			sent: sent - before,
			issues: held.problems.size + log.issues.size,
			status,
		});
		let mine = false;
		try {
			keys();
			mine = await core.step(async () => {
				const taken = await core.lease.take();
				if (!taken) return false;
				if (!taken.fresh || core.isStale() || core.assumed.size > 0)
					await core.reload();
				return true;
			});
			if (!mine) return result("syncing");
			return result(
				await run((n) => {
					pulled += n;
				}),
			);
		} catch (error) {
			if (!(error instanceof VaultFailure)) {
				// A step stopped midway, or another opener went on from here.
				core.markStale();
				if (error instanceof Locked) return result("locked");
				if (error instanceof LeaseLost) return result("syncing");
				throw error;
			}
			host.warn("Sync stopped", error.code ?? String(error.status));
			if (error.code === "protection_keys_missing") return result("locked");
			if (!error.conflict) return result("offline");
			// Conflicts that no pull explains: the feed is behind, or a version is
			// known wrong. The next pull goes over everything.
			await hold(() => held.startOver());
			return result("syncing");
		} finally {
			if (mine) await core.lease.release().catch(() => undefined);
		}
	}

	let syncing: Promise<SyncResult> | null = null;
	let next: Promise<SyncResult> | null = null;
	const start = () => {
		syncing = once().finally(() => {
			syncing = null;
		});
		return syncing;
	};
	return {
		/** One runs at a time; everyone who asks meanwhile shares the one after it. */
		sync(): Promise<SyncResult> {
			if (!syncing && !next) return start();
			next ??= (syncing ?? Promise.resolve())
				.catch(() => undefined)
				.then(() => {
					next = null;
					return start();
				});
			return next;
		},
		/** Runs a change of the held records between two syncs, this opener's and any other's. */
		async between(work: () => Promise<void>): Promise<void> {
			await persist(host, async () => {
				await syncing?.catch(() => undefined);
				const done = await core.step(async () => {
					const taken = await core.lease.take();
					if (!taken) return false;
					if (!taken.fresh || core.isStale()) await core.reload();
					await work();
					await core.lease.release();
					return true;
				});
				if (!done) await host.sleep(waitAfter(1));
				return !done;
			});
			core.changed();
		},
	};
}
