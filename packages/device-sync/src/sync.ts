// Pulling, settling and uploading.
//
// The server's answers are not proof. What an upload came to is decided only by
// a head this phone opened: it is stored when the head names it, and never will
// be when the head is past the version it was made on and does not. Until such
// a head was seen it stays in doubt, and its actions stay pending; an upload
// that was answered is no different from one whose answer was lost.
//
// Pulled rows are taken in only when they add up to the head that came with
// them, so the rows never show half of an upload. When they do not after a
// second look at the whole vault, the server is holding something back, and the
// person is told.
import { isBack } from "./aside";
import type { Core } from "./core";
import { Locked } from "./core";
import { type Held, isApart, type Merged } from "./held";
import { fromVault, persist, VaultFailure, waitAfter } from "./network";
import { createPeriod, isOtherPeriod, periodIn } from "./period";
import { createPrepare, type Upload } from "./prepare";
import { type Pulled, pullPages } from "./pull";
import { openWire, type Payload } from "./records";
import { createRestore } from "./restore";
import { LeaseLost } from "./stored-keys";
import type { Receipt, RecordProblem, SyncResult } from "./types";

/** Pulls made again, with a wait, before the feed is taken as it is. */
const MAX_DOUBTS = 4;

/** What one sync still wonders about. */
interface Doubts {
	/** Pulls made again so far. */
	tries: number;
	/** The next pull goes over the whole vault. */
	fromStart: boolean;
	/** The upload the server said it stored, until a head shows it. */
	answered: string | null;
	/** A head above this version is wanted, whatever else there is to send. */
	raiseOver: number | null;
	/** The server was restored since the last pull that was taken in. */
	restored: boolean;
	/** What the phone holds is not known to be up to date. */
	behind: boolean;
}

export function createSync(core: Core) {
	const { host, p, log, held, rows, checksum, keys, idOfHead } = core;
	const { prepare } = createPrepare(core);
	const { adopt, keepLostUnder } = createRestore(core);
	const period = createPeriod(core);

	/** A step that changes a store: only while no other opener took over. */
	const hold = <T>(work: () => Promise<T>): Promise<T> =>
		core.step(async () => {
			await core.lease.renew();
			return work();
		});

	// ── What the server has ─────────────────────────────────────────────────

	/** Settles every upload a head speaks about: stored, or never to be. */
	async function settleKnown() {
		for (;;) {
			const stored = core.storedBatch();
			if (!stored) break;
			await core.settle(stored);
		}
		const given = held.feed().head;
		for (const batch of [...log.batches.values()])
			if (given && given.version > batch.base) await log.forget(batch.id);
	}

	/**
	 * Every upload writes the head, so a pull that gives records without it is
	 * not up to date: the feed holds back what was written since the oldest open
	 * transaction. Nothing is missing or withheld yet.
	 */
	function isBehind({ ids, whole }: Pulled): boolean {
		const isStored =
			!whole && !held.feed().complete && held.records.has(idOfHead());
		return (whole || ids.size > 0) && !ids.has(idOfHead()) && !isStored;
	}

	const merge = ({ wires, ids, whole }: Pulled, isLast: boolean): Merged =>
		held.merge(
			wires,
			(wire) => openWire(p, keys(), wire),
			isLast && whole ? ids : null,
			{
				id: idOfHead(),
				mark: log.vault()?.mark ?? 0,
				wroteBy: (payload) => {
					const phones = payload.phones as Payload | undefined;
					return log.batches.get(String(phones?.[log.phone()]))?.wrote;
				},
				print: core.print,
			},
		);
	/** The held records as they will be. */
	function* after({ changed }: Merged): Generator<[string, Held]> {
		for (const [id, record] of held.records)
			if (!changed.has(id)) yield [id, record];
		for (const [id, record] of changed) if (record) yield [id, record];
	}

	/**
	 * Whether the records are the ones the server's head speaks of. `unknown`:
	 * its head could not be opened, or the person accepted the vault as it is.
	 */
	function judge(merged: Merged): "whole" | "wrong" | "unknown" {
		const id = idOfHead();
		const head = merged.changed.get(id) ?? held.records.get(id);
		const { given } = merged;
		if (!head || given?.version !== head.s || head.aside === head.s)
			return "unknown";
		return checksum.fits(given.payload, after(merged)) ? "whole" : "wrong";
	}

	/**
	 * Whether the vault that adds up is another one than this phone has: older,
	 * or gone on from an older one. Another content of a record under the very
	 * head this phone holds is not that: no phone wrote both.
	 */
	function wentBack(merged: Merged): boolean {
		const before = held.records.get(idOfHead());
		const head = merged.changed.get(idOfHead()) ?? before;
		const isMoved = head?.p !== before?.p;
		for (const [id, record] of after(merged))
			if (
				isApart(record) &&
				(isMoved || id === idOfHead() || record.bad !== "forked")
			)
				return true;
		return false;
	}

	const accused = () => {
		const kind = held.problems.get(idOfHead())?.kind;
		return kind === "withheld" || kind === "older";
	};
	/** The head the last whole pull did not add up to. */
	let wrongHead: string | null = null;
	/**
	 * Whether two looks at the whole vault, however far apart, found the same
	 * head and records that do not add up to it. An upload between two pages
	 * does that once; the next look then has its head, or none while the feed is
	 * behind.
	 */
	function isProven(pages: Pulled, { given }: Merged): boolean {
		if (!pages.whole || !given) return false;
		const name = `${given.version}:${core.print(given.payload)}`;
		const isSame = wrongHead === name;
		wrongHead = name;
		return isSame;
	}

	/** What to say of each record this pull is about, null taking back what was said. */
	function findings(merged: Merged, verdict: ReturnType<typeof judge>) {
		const found = new Map<string, RecordProblem | null>();
		const head = idOfHead();
		for (const id of merged.changed.keys()) found.set(id, null);
		for (const [id, record] of after(merged)) {
			const { bad, aside, s } = record;
			if (!bad) continue;
			// Not said of a head nobody could open: it may explain them.
			if (isApart(record) && verdict === "unknown") found.delete(id);
			else found.set(id, aside === s ? null : bad);
		}
		if (verdict === "wrong") found.set(head, found.get(head) ?? "withheld");
		else if (!found.has(head)) found.set(head, null);
		return found;
	}

	/** Stores a merged pull; answers how many rows have content this phone did not write. */
	async function takeIn(
		merged: Merged,
		{ cursor }: Pulled,
		complete: boolean,
		verdict: ReturnType<typeof judge>,
	): Promise<number> {
		const id = idOfHead();
		const { changed, given } = merged;
		const fresh = [...changed].filter(
			([record, now]) =>
				record !== id && now?.p !== held.records.get(record)?.p,
		);
		const said = [...findings(merged, verdict)].filter(
			([record, kind]) => (held.problems.get(record)?.kind ?? null) !== kind,
		);
		const feed = held.feed();
		const isNews = changed.size + said.length > 0 || feed.cursor !== cursor;
		if (isNews || feed.complete !== complete)
			await held.commit(changed, new Map(said), {
				vault: id,
				cursor,
				complete,
				...(given ? { head: given } : {}),
			});
		if (!complete) return fresh.length;
		await noteHead();
		const wrote = core.storedBatch()?.wrote ?? {};
		await settleKnown();
		if (fresh.length > 0) {
			rows.refresh(fresh.map(([record]) => record));
			await listRefused();
			core.changed();
		}
		for (const aside of log.asides())
			if (isBack(aside, (record) => held.records.get(record)?.p))
				await log.dropAside(aside.id);
		return fresh.filter(([record, now]) => wrote[record]?.version !== now?.v)
			.length;
	}

	/** Remembers the accepted head beyond the cache. */
	async function noteHead() {
		const vault = log.vault();
		const { v = 0, p: head } = core.head() ?? {};
		if (!vault || !head || v === 0) return;
		const period = periodIn(head);
		await log.setVault({
			head: idOfHead(),
			mark: v,
			highest: Math.max(vault.highest, v),
			...(period ? { period } : {}),
			...(vault.left ? { left: vault.left } : {}),
		});
	}

	/** Lists the records the database did not take. */
	async function listRefused() {
		const bad = new Map<string, Held>();
		const found = new Map<string, RecordProblem | null>();
		for (const id of rows.refused) {
			const record = held.records.get(id);
			if (!record || record.bad) continue;
			bad.set(id, { ...record, bad: "unreadable" });
			found.set(id, record.aside === record.s ? null : "unreadable");
		}
		if (bad.size > 0) await held.commit(bad, found);
	}

	// ── One sync ────────────────────────────────────────────────────────────

	/**
	 * Whether the vault under the phone's keys is the one it is in. Another key
	 * set has another vault, and so another period: only a receipt leads there.
	 */
	async function isInVault(): Promise<boolean> {
		const id = idOfHead();
		const vault = log.vault();
		if (vault?.period && vault.head !== id) {
			await markOther(true);
			return false;
		}
		if ((held.feed().vault ?? id) !== id) {
			await held.bind(id);
			rows.forget();
		}
		if (vault?.head === id) return true;
		for (const batch of [...log.batches.values()]) await log.forget(batch.id);
		const { left } = vault ?? {};
		await log.setVault({
			head: id,
			mark: 0,
			highest: 0,
			...(left && { left }),
		});
		return true;
	}
	async function markOther(isOther: boolean) {
		const now = log.vault();
		if (!now || !!now.isOther === isOther) return;
		const { isOther: _was, ...vault } = now;
		await log.setVault(isOther ? { ...vault, isOther } : vault);
		core.changed();
	}

	/**
	 * The rows the server still owns, and its rates. Something pending was priced
	 * with the ones there are, and what the person was told has to come out again
	 * when it is sent: other rates wait for that. Answers whether they do.
	 */
	async function pullPlain(): Promise<boolean> {
		const shared = await fromVault(() => host.rows.shared());
		await core.step(core.catchUp);
		const isPriced = log.rates() !== null && log.pending().length > 0;
		const rates = isPriced ? null : await fromVault(() => host.rows.rates());
		return hold(async () => {
			const isShared = await rows.keepShared(shared);
			const use = rates ? await log.useOther(rates) : "wait";
			if (use === "used") rows.forget();
			if (isShared || use === "used") core.changed();
			return use === "wait";
		});
	}

	/** One pull is in: takes it in when it adds up, and answers what to send, `again` for another pull, or null at the end. */
	async function turn(
		pages: Pulled,
		doubts: Doubts,
		count: (pulled: number) => void,
	): Promise<Upload | "again" | null> {
		/** Pull once more, the last time over the whole vault. */
		const again = (fromStart: boolean) => {
			doubts.behind = doubts.tries === MAX_DOUBTS;
			if (doubts.behind) return null;
			doubts.tries++;
			doubts.fromStart = fromStart || doubts.tries === MAX_DOUBTS;
			return "again" as const;
		};
		doubts.restored ||= pages.restored;
		if (isBehind(pages)) return again(false);
		const merged = merge(pages, true);
		const isOther = isOtherPeriod(log.vault(), merged.given?.payload);
		await markOther(isOther);
		if (isOther) {
			// Of a first pull some pages are stored already: they are not ours.
			if (!held.feed().complete) await held.bind(idOfHead());
			doubts.behind = true;
			return null;
		}
		const verdict = judge(merged);
		if (verdict === "wrong" && !accused() && !isProven(pages, merged))
			return again(true);
		const { restored } = doubts;
		if (verdict !== "whole") await (restored && keepLostUnder(merged));
		else if (restored || wentBack(merged)) await adopt(merged, { restored });
		count(await takeIn(merged, pages, true, verdict));
		doubts.restored = false;
		doubts.behind = !core.ready();
		if (doubts.behind) return null;
		if (doubts.answered && log.batches.has(doubts.answered)) {
			if (!pages.whole) return again(false);
			// Every upload before this pull is in it, and this one is not.
			await log.list({ id: `dropped:${doubts.answered}`, kind: "dropped" });
			core.changed();
		} else if (doubts.answered) doubts.tries = 0;
		doubts.answered = null;
		const { raiseOver } = doubts;
		const isLow =
			raiseOver !== null && (log.vault()?.highest ?? 0) <= raiseOver;
		return core.runner.startingOver(() => prepare(isLow));
	}

	async function run(
		count: (pulled: number) => void,
		raiseOver: number | null,
	): Promise<"ok" | "syncing"> {
		if (!(await hold(isInVault))) return "syncing";
		const ratesWait = await pullPlain();
		const doubts: Doubts = {
			tries: 0,
			fromStart: false,
			answered: null,
			raiseOver,
			restored: false,
			behind: false,
		};
		await persist(host, async () => {
			const { cursor, complete } = held.feed();
			const from = doubts.fromStart ? undefined : cursor;
			const store = (page: Pulled) =>
				hold(async () => {
					const merged = merge(page, false);
					count(await takeIn(merged, page, false, "unknown"));
				});
			const pages = await pullPages(host, from, complete ? undefined : store);
			doubts.fromStart = false;
			const next = await hold(() => turn(pages, doubts, count));
			if (next === "again") {
				await host.sleep(waitAfter(doubts.tries));
				return true;
			}
			if (!next) return false;
			// The step before may have outlived the lease: whoever went on from
			// there may be sending the same actions.
			await hold(async () => {});
			await fromVault(() => host.vault.writes({ writes: next.writes }));
			doubts.answered = next.id;
			return true;
		});
		if (ratesWait && log.pending().length === 0) await pullPlain();
		return doubts.behind ? "syncing" : "ok";
	}

	/** What a sync that stopped came to. */
	async function stopped(error: unknown): Promise<SyncResult["status"]> {
		if (!(error instanceof VaultFailure)) {
			// A step stopped midway, or another opener went on from here.
			core.markStale();
			if (error instanceof Locked) return "locked";
			if (error instanceof LeaseLost) return "syncing";
			throw error;
		}
		host.warn("Sync stopped", error.code ?? String(error.status));
		if (error.code === "protection_keys_missing") return "locked";
		if (!error.conflict) return "offline";
		// Conflicts that no pull explains: the feed is behind, or a version is
		// known wrong. The next pull goes over everything.
		await hold(() => held.startOver());
		return "syncing";
	}

	async function once(raiseOver: number | null = null): Promise<SyncResult> {
		const before = core.sent();
		let pulled = 0;
		const result = (status: SyncResult["status"]): SyncResult => ({
			pulled,
			sent: core.sent() - before,
			issues: core.issues().length,
			status,
			...(status === "syncing" && log.vault()?.isOther
				? { otherPeriod: true }
				: {}),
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
			const count = (n: number) => {
				pulled += n;
			};
			return result(await run(count, raiseOver));
		} catch (error) {
			return result(await stopped(error).catch(stopped));
		} finally {
			if (mine) await core.lease.release().catch(() => undefined);
		}
	}

	let syncing: Promise<SyncResult> | null = null;
	let next: Promise<SyncResult> | null = null;
	const start = (raiseOver?: number) => {
		syncing = once(raiseOver).finally(() => {
			syncing = null;
		});
		return syncing;
	};
	/** Starts one when none is running: looked at and begun in one go, so two that waited never run together. */
	async function inTurn(begin: () => Promise<SyncResult>): Promise<SyncResult> {
		while (syncing) await syncing.catch(() => undefined);
		return begin();
	}
	/** Runs a change of what is held between two syncs, this opener's and any other's. */
	async function between(work: () => Promise<void>): Promise<void> {
		await persist(host, async () => {
			await syncing?.catch(() => undefined);
			const done = await core
				.step(async () => {
					const taken = await core.lease.take();
					if (!taken) return false;
					if (!taken.fresh || core.isStale()) await core.reload();
					await work();
					await core.lease.release();
					return true;
				})
				.catch((error) => {
					core.markStale();
					if (error instanceof LeaseLost) return false;
					throw error;
				});
			if (!done) await host.sleep(waitAfter(1));
			return !done;
		});
		core.changed();
	}
	return {
		/** One runs at a time; everyone who asks meanwhile shares the one after it. */
		sync(): Promise<SyncResult> {
			if (!syncing && !next) return start();
			next ??= inTurn(() => {
				next = null;
				return start();
			});
			return next;
		},
		between,
		/** At the person's word: the server's copies hold, and what they lack is set aside. */
		async takeServers(): Promise<void> {
			const changed: Merged["changed"] = new Map();
			const given = held.feed().head;
			const merged: Merged = { changed, given, replaced: new Map() };
			await adopt(merged, { restored: false, anyway: true });
			const found = [...changed.keys()].map((id): [string, null] => [id, null]);
			await held.startOver(changed, new Map(found));
			const head = core.head();
			const vault = log.vault();
			if (head?.p && vault) await log.setVault({ ...vault, mark: head.s });
			rows.forget();
		},
		period: {
			known: () => core.step(async () => period.known()),
			receiptFor: (head?: number) =>
				core.step(async () => period.receiptFor(head)),
			fits: (receipts: readonly Receipt[]) =>
				core.step(async () => period.fits(receipts)),
			async startOver(receipts: readonly Receipt[]): Promise<boolean> {
				let isDone = false;
				await between(async () => {
					// Checked where the rows are dropped, whatever the host asked before.
					isDone = period.fits(receipts);
					if (isDone) await period.leave();
				});
				return isDone;
			},
			async raiseHead(): Promise<boolean> {
				let from = 0;
				const { status } = await inTurn(() => {
					from = log.vault()?.highest ?? 0;
					return start(from);
				});
				return status === "ok" && (log.vault()?.highest ?? 0) > from;
			},
		},
	};
}
