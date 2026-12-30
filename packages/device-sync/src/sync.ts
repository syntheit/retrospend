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

import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { VAULT_ENTITIES } from "@retrospend/crypto";
import { type Aside, isBack } from "./aside";
import { balancesToCheck } from "./check";
import { unprovenIn } from "./checksum";
import type { Core } from "./core";
import { Locked } from "./core";
import { learnedFrom, together } from "./counts";
import { type Held, isUnknown, isUnread, type Merged } from "./held";
import { createJudge } from "./judge";
import { isKeep, type KeepInput } from "./keep";
import { createMend } from "./mend";
import { gapIn } from "./mended";
import { nameOf } from "./namers";
import { createNaming, type Raise } from "./naming";
import { fromVault, persist, VaultFailure, waitAfter } from "./network";
import { createPeriod, isOtherPeriod } from "./period";
import { createPlain } from "./plain";
import { createPrepare, type Upload } from "./prepare";
import { type Proven, proofIn, type Verdict, vouchedIn } from "./proven";
import { type Pulled, pullPages } from "./pull";
import { createRestore } from "./restore";
import { knewOf } from "./sealing";
import { createSettling } from "./settle";
import { isGone } from "./still-there";
import { LeaseLost } from "./stored-keys";
import type {
	Accepted,
	Issue,
	Receipt,
	RecordProblem,
	SyncResult,
} from "./types";

/** Pulls made again, with a wait, before the feed is taken as it is. */
const MAX_DOUBTS = 4;

/** Rounds a sync goes again for new rates while somebody keeps writing. */
const MORE_ROUNDS = 3;

const nameIn = ({ table, rowId }: Aside["rows"][number]) =>
	nameOf(table, rowId);

/** What one sync still wonders about. */
interface Doubts {
	/** Pulls made again so far. */
	tries: number;
	/** The next pull goes over the whole vault. */
	fromStart: boolean;
	/** The upload the server said it stored, until a head shows it. */
	answered: string | null;
	/** A head that counts an upload made since is wanted, whatever else there is to send. */
	raise: Raise | null;
	/** The server was restored since the last pull that was taken in. */
	restored: boolean;
	/** What the phone holds is not known to be up to date. */
	behind: boolean;
	/** A head was made for a vault that seemed to have none. */
	madeHead: boolean;
}

export function createSync(core: Core) {
	const { host, log, held, rows, keys, idOfHead } = core;
	/** A step that changes a store: only while no other opener took over. */
	const hold = <T>(work: () => Promise<T>): Promise<T> =>
		core.step(async () => {
			await core.lease.renew();
			return work();
		});

	const { prepare } = createPrepare(core);
	const { adopt, holdParts, keepBeside, keepLostUnder, keepUnseen } =
		createRestore(core);
	const { settleKnown, settleStored, storedIn } = createSettling(core);
	const naming = createNaming(core);
	const pullPlain = createPlain(core, hold);
	const period = createPeriod(core);
	const mend = createMend(core);
	const judging = createJudge(core);
	const { isBehind, merge, judge, wentBack, accused, isProven, findings } =
		judging;

	// ── What the server has ─────────────────────────────────────────────────

	/**
	 * Lets go of the choices that nobody has to decide any more: the server has the
	 * rows again, or whoever wrote what is there now had seen them (sealing.ts). Not of
	 * a row that a Keep of this phone has, as that may be taken back, or was and is
	 * listed again. Only in a vault that is proven: a server could give the lost
	 * version once more, and take the choice away by it. Each pull looks again.
	 */
	async function dropDecided(_proof: Proven): Promise<void> {
		// One listed again by an undo (store.ts) has its rows until that is sent,
		// and is stored before it.
		const isUndoing = ({ id, undone }: Aside) =>
			undone && !log.entries.get(id)?.sentAt;
		const now = (table: string, rowId: string) =>
			held.records.get(core.idOf(table, rowId));
		const isOpen = ({ rows: lost }: Aside) =>
			lost.some(({ table, rowId }) => isUnknown(now(table, rowId)));
		const kept = new Set(
			[...log.entries.values()].flatMap(({ action }) =>
				isKeep(action.route)
					? (action.input as KeepInput).rows.map(nameIn)
					: [],
			),
		);
		const isDecided = ({ rows: lost }: Aside) =>
			lost.every(
				(row) =>
					!kept.has(nameIn(row)) &&
					knewOf(core.p, now(row.table, row.rowId), row.seen ?? []),
			);
		for (const aside of log.asides())
			if (
				!isUndoing(aside) &&
				!isOpen(aside) &&
				(isBack(aside, (table, rowId) => now(table, rowId)?.p) ||
					isDecided(aside))
			)
				await log.dropAside(aside.id);
	}

	/** Stores a merged pull; answers how many rows have content this phone did not write. */
	async function takeIn(
		merged: Merged,
		{ cursor }: Pulled,
		complete: boolean,
		verdict: Verdict,
		/** The pull is over, this is not one of its first pages. */
		isEnd: boolean,
	): Promise<number> {
		const id = idOfHead();
		const { changed, given } = merged;
		const fresh = [...changed].filter(
			([record, now]) =>
				record !== id && now?.p !== held.records.get(record)?.p,
		);
		// Before its head came, a record with the label of another period says nothing:
		// the whole vault may be of that one. So each page tells of its own others.
		const isTold = (record: string) =>
			isEnd || (changed.has(record) && !merged.foreign.has(record));
		const said = [...findings(merged, verdict)].filter(
			([record, kind]) =>
				isTold(record) && (held.problems.get(record)?.kind ?? null) !== kind,
		);
		// A phone that knew no period compared no label. The next look at all of the
		// vault names the record that does not belong there.
		const isUnnamed = verdict === "wrong" && log.vault()?.period === undefined;
		const feed = held.feed();
		// Without its rows of before, or before they are all here, a phone cannot
		// tell what is missing under a head it cannot read.
		const headNow = changed.get(id) ?? held.records.get(id);
		const isHeadless = !headNow && held.records.size + changed.size > 0;
		const partial = isEnd
			? (isHeadless || isUnread(headNow)) && !(complete && headNow?.p)
			: !!feed.partial && !complete;
		const { bad: badHead, p: head } = changed.get(id) ?? core.head() ?? {};
		// An upload with a record nobody here could read is not known, but for
		// this phone's own ones: a restore may take it before it is ever read.
		const isBlind = [...judging.after(merged)].some(
			([, r]) => isUnread(r) || gapIn(r.p),
		);
		const proof = proofIn(verdict);
		const vouched = vouchedIn(proof);
		const knows =
			!complete || !head || badHead
				? feed.knows
				: together(
						feed.knows,
						learnedFrom(head, isBlind ? null : vouched, log.vault()?.writer),
					);
		const isNews = changed.size + said.length > 0 || feed.cursor !== cursor;
		const isOther = feed.complete !== complete || !!feed.partial !== partial;
		// What was set aside at the end of the period was of the rows of before.
		if (isNews) await naming.forgetBeside();
		if (isNews || isOther)
			await held.commit(changed, new Map(said), {
				vault: id,
				cursor,
				complete,
				...(given ? { head: given } : {}),
				...(partial && { partial }),
				// Whoever kept the head back may have moved the cursor past it.
				...(((partial && isHeadless) || isUnnamed) && {
					fromStart: true as const,
				}),
				...(knows && { knows }),
				...(!vouched &&
					(feed.unsure || fresh.length > 0) && { unsure: true as const }),
			});
		// Rows of the pages before were stored and never put in the database.
		if (isOther) rows.forget();
		// Only when something is new. Under a head nobody can read every pull is
		// partial, and a screen that reads again on each would sync again.
		if (partial && (isNews || isOther)) core.changed();
		if (!complete) return fresh.length;
		await naming.noteHead();
		const wrote = core.storedBatch()?.wrote ?? {};
		await settleKnown(proof);
		if (fresh.length > 0) {
			rows.refresh(fresh.map(([record]) => record));
			await listRefused();
			core.changed();
		}
		if (proof) await dropDecided(proof);
		return fresh.filter(([record, now]) => wrote[record]?.version !== now?.v)
			.length;
	}

	/** Lists the records the database did not take. */
	async function listRefused() {
		const bad = new Map<string, Held>();
		const found = new Map<string, RecordProblem | null>();
		for (const id of rows.refused) {
			const record = held.records.get(id);
			if (!record || record.bad) continue;
			bad.set(id, { ...record, bad: "unreadable", why: "newer_app" });
			found.set(id, "unreadable");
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
		const { vault: from = id } = held.feed();
		if (from !== id) {
			// In no period, so none says whose they are, or that they may go.
			await period.keepWaiting(id, []);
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
	/**
	 * The same as in `run`, before the rows of a period that ended are held against
	 * the server's or wait for another vault. No head there names the upload: what
	 * it did would be listed as lost, and run again as well. A phone without keys
	 * comes here too.
	 */
	async function finishTakenIn(): Promise<void> {
		if (core.takenIn()) await settleStored();
	}
	async function markOther(isOther: boolean) {
		const now = log.vault();
		if (!now || !!now.isOther === isOther) return;
		const { isOther: _was, ...vault } = now;
		await log.setVault(isOther ? { ...vault, isOther } : vault);
		core.changed();
	}

	/** Decides what this phone's own copies are to the vault's, before anything is stored. */
	async function sortOut(
		merged: Merged,
		verdict: Verdict,
		restored: boolean,
	): Promise<void> {
		const proof = proofIn(verdict);
		const isBack = restored || wentBack(merged);
		if (isBack || naming.isForgotten(merged.given?.payload))
			await naming.takeNewName();
		if (isBack) {
			const after = new Map(judging.after(merged));
			const replaced = mend.forgetAges(merged, after);
			await keepLostUnder({ ...merged, replaced });
			// Told of the restore just now or, under a head nobody could read, before.
			await (proof ? adopt(merged) : keepLostUnder(merged));
		} else {
			mend.closeGaps(merged);
			await keepUnseen(merged, mend.writtenOver(merged.changed));
		}
		if (!proof) holdParts(merged);
		const after = new Map(judging.after(merged));
		if (verdict === "wrong") mend.waitForWord(merged, after);
		if (proof && merged.given) mend.putBack(merged, after, merged.given);
		mend.settleMoney(merged);
	}

	/** One pull is in: takes it in when it adds up, and answers what to send, `again` for another pull, `headless` when the server has to be asked for its head, or null at the end. */
	async function turn(
		pages: Pulled,
		doubts: Doubts,
		count: (pulled: number) => void,
	): Promise<Upload | "again" | "headless" | null> {
		/** Pull once more, the last time over the whole vault. */
		const again = (fromStart: boolean) => {
			doubts.behind = doubts.tries === MAX_DOUBTS;
			if (doubts.behind) return null;
			doubts.tries++;
			doubts.fromStart = fromStart || doubts.tries === MAX_DOUBTS;
			return "again" as const;
		};
		doubts.restored ||= pages.restored;
		const isLate = isBehind(pages);
		if (isLate && mend.isHeadGone()) {
			// It waits for the person, or for a head to come after all.
			doubts.behind = !core.head()?.asked;
			if (doubts.behind) return null;
		} else if (isLate && again(false)) return "again";
		const merged = merge(pages, true);
		if (isLate) {
			const head =
				!doubts.madeHead && mend.headAgain(new Map(judging.after(merged)));
			if (head && head !== "waits") return { writes: [head] };
			// Every look was in vain. A phone that has shown nothing yet shows what
			// there is; the next sync takes the head when it was only behind.
			if (pages.whole && !held.feed().complete)
				count(await takeIn(merged, pages, false, "unknown", true));
			return head === "waits" ? "headless" : null;
		}
		for (const batch of storedIn(merged)) judging.compareOwn(merged, batch);
		// Without a head yet there is nothing to tell a period by.
		const { given } = merged;
		const isOther = !!given && isOtherPeriod(log.vault(), given.payload);
		await markOther(isOther);
		if (isOther) {
			// Of a first pull some pages are stored already: they are not ours.
			if (!held.feed().complete) await held.bind(idOfHead(), new Map());
			doubts.behind = true;
			return null;
		}
		// Before two looks agree, nothing is written over it.
		if (judging.isFirstSight(merged)) return again(true);
		const verdict = judge(merged);
		if (verdict === "wrong" && !accused() && !isProven(pages, merged))
			return again(true);
		await sortOut(merged, verdict, doubts.restored);
		// A first pull that met no head it adds up to may hold half an upload.
		const isWhole = held.feed().complete || verdict !== "unknown";
		count(await takeIn(merged, pages, isWhole, verdict, true));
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
		const isLow = doubts.raise !== null && !naming.isRaised(doubts.raise);
		core.runner.allowAll();
		return core.runner.startingOver(() => prepare(isLow));
	}

	/**
	 * Whether the vault can be this period's at all. After it ended, records without
	 * a head are the first uploads of the next turn-on, whose head goes last.
	 */
	async function isPeriodOn(): Promise<boolean> {
		const { state, receipts } = await fromVault(() => host.protection());
		return state === "ON" && period.read(receipts) === null;
	}

	/** Pulls and sends until there is nothing left to send. */
	async function exchange(
		doubts: Doubts,
		count: (pulled: number) => void,
	): Promise<void> {
		await persist(host, async () => {
			const { cursor, complete, fromStart } = held.feed();
			const from = doubts.fromStart || fromStart ? undefined : cursor;
			/** Before a page is held against anything. */
			const notice = async (page: Pulled) => {
				await judging.noticeRestore(page, cursor);
				if (!page.isFirst || !page.restored || held.feed().complete) return;
				// What there is of a first pull is of a vault that is gone. When the
				// period ended with it, this phone's own rows wait until it leaves that.
				// When the server was restored, its mark of the head says so.
				const { receipts } = await fromVault(() => host.protection());
				await hold(async () => {
					const id = idOfHead();
					const isEnd = period.read(receipts) !== null;
					await (isEnd
						? period.keepWaiting(id, receipts)
						: held.bind(id, new Map()));
				});
			};
			const store = async (page: Pulled) => {
				if (page.isFirst) await notice(page);
				// Rows wait for the end of this pull, so nothing is taken in before.
				if (held.feed().complete) return false;
				await hold(async () => {
					const merged = merge(page, false);
					count(await takeIn(merged, page, false, "unknown", false));
				});
				return true;
			};
			const pages = await pullPages(host, from, complete ? undefined : store);
			doubts.fromStart = false;
			await notice(pages);
			const next = await hold(() => turn(pages, doubts, count));
			if (next === "again") {
				await host.sleep(waitAfter(doubts.tries));
				return true;
			}
			if (!next) return false;
			if (next === "headless") {
				const head = { id: idOfHead(), ...VAULT_ENTITIES.head };
				if ((await isPeriodOn()) && (await isGone(host, [head]))) {
					await hold(mend.listHeadGone);
					core.changed();
				}
				return false;
			}
			// The step before may have outlived the lease: whoever went on from
			// there may be sending the same actions.
			await hold(async () => {});
			const { id, writes } = next;
			doubts.madeHead ||= id === undefined;
			if (id === undefined && !(await isPeriodOn())) return true;
			await fromVault(() => host.vault.writes({ writes }));
			if (id !== undefined) doubts.answered = id;
			return true;
		});
	}

	/** `inStep`: told whenever it is known whether the rates in use are the server's. */
	async function run(
		count: (pulled: number) => void,
		raise: Raise | null,
		inStep: (isInStep: boolean) => void,
	): Promise<"ok" | "syncing"> {
		if (!(await hold(isInVault))) return "syncing";
		// The app died before all of an upload was settled. That is finished before
		// the server is asked: once it was restored its head does not name the
		// upload, and the rest would run again after newer actions.
		if (core.takenIn()) await hold(() => settleKnown(core.proof()));
		const askRates = async () => {
			const came = await pullPlain();
			inStep(came === "in step");
			return came;
		};
		const doubts: Doubts = {
			tries: 0,
			fromStart: false,
			answered: null,
			raise,
			restored: false,
			behind: false,
			madeHead: false,
		};
		let rates = await askRates();
		await exchange(doubts, count);
		// A write that came in while they were fetched is sent first.
		for (
			let n = 0;
			rates === "wait" && !doubts.behind && n < MORE_ROUNDS;
			n++
		) {
			const waiting = log.pending().length;
			if (waiting > 0) {
				await exchange(doubts, count);
				if (log.pending().length >= waiting) break;
			}
			rates = await askRates();
		}
		return doubts.behind ? "syncing" : "ok";
	}

	/** Everything listed, with what a discard of it does. */
	const issues = (): Issue[] => [
		...core.issues((issue) => {
			const { why } = held.records.get(issue.id) ?? {};
			const discarding = mend.discardingOf(issue.id, issue.kind);
			const mayLeave = mend.mayLeave(issue.id, issue.kind);
			const isHead = issue.id === held.feed().vault;
			return {
				...issue,
				...(why && { why }),
				...(isHead && { isHead }),
				...(mayLeave && { mayLeave }),
				discarding,
			} as Issue;
		}),
		...balancesToCheck(core),
		...unproven(),
	];
	/** The mark of the head: nobody can take it off, and it goes with the period. */
	function unproven(): Issue[] {
		const { vault: id, complete } = held.feed();
		if (!id || !complete) return [];
		return unprovenIn(held.records.get(id)?.p) === undefined
			? []
			: [{ id, kind: "unproven", discarding: "refused", mayLeave: true }];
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
		if (error.full) return "full";
		if (!error.conflict) return "offline";
		// Conflicts that no pull explains: the feed is behind, or a version is
		// known wrong. The next pull goes over everything.
		await hold(() => held.startOver());
		return "syncing";
	}

	async function once(raise: Raise | null = null): Promise<SyncResult> {
		const before = core.sent();
		let pulled = 0;
		let ratesWait = true;
		const result = (status: SyncResult["status"]): SyncResult => ({
			pulled,
			sent: core.sent() - before,
			issues: issues().length,
			status,
			...(status === "syncing" && log.vault()?.isOther
				? { otherPeriod: true }
				: {}),
			...(ratesWait && { ratesWait }),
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
			const inStep = (isInStep: boolean) => {
				ratesWait = !isInStep;
			};
			return result(await run(count, raise, inStep));
		} catch (error) {
			return result(await stopped(error).catch(stopped));
		} finally {
			if (mine) await core.lease.release().catch(() => undefined);
		}
	}

	let syncing: Promise<SyncResult> | null = null;
	let next: Promise<SyncResult> | null = null;
	const start = (raise?: Raise) => {
		syncing = once(raise).finally(() => {
			syncing = null;
		});
		return syncing;
	};
	/** Starts one when none is running: looked at and begun in one go, so two that waited never run together. */
	async function inTurn(begin: () => Promise<SyncResult>): Promise<SyncResult> {
		while (syncing) await syncing.catch(() => undefined);
		return begin();
	}
	/** Answers over what every opener stored by now. */
	const upToDate = <T>(ask: () => T): Promise<T> =>
		core.step(async () => {
			await core.upToDate();
			return ask();
		});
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
		issues,
		mend,
		/** At the person's word: the server's copies hold, and what they lack is set aside. */
		async takeServers(): Promise<void> {
			await naming.takeNewName();
			const changed: Merged["changed"] = new Map();
			const given = held.feed().head;
			const [replaced, own] = [new Map(), new Map()];
			const foreign = new Set<string>();
			const merged: Merged = { changed, given, replaced, own, foreign };
			await adopt(merged, { anyway: true });
			const found = [...changed.keys()].map((id): [string, null] => [id, null]);
			// What they bring is not among what this phone knows before the next pull
			// that is proven: until then no receipt speaks for them (holding.ts).
			await held.startOver(changed, new Map(found), true);
			const head = core.head();
			const vault = log.vault();
			if (head?.p && vault) await log.setVault({ ...vault, mark: head.s });
			rows.forget();
		},
		period: {
			known: () => upToDate(period.known),
			receiptFor: (head?: number) => upToDate(() => period.receiptFor(head)),
			owed: () => upToDate(period.owed),
			receiptWithout: () => upToDate(period.receiptWithout),
			read: (receipts: readonly Receipt[]) =>
				upToDate(() => period.read(receipts)),
			fits: (receipts: readonly Receipt[], how?: Accepted) =>
				upToDate(() => period.isEnded(receipts, how)),
			mayGo: (receipts: readonly Receipt[], how?: Accepted) =>
				upToDate(() => period.mayGo(receipts, how)),
			keepBeside: (
				given: readonly WireRecord[],
				receipts: readonly Receipt[],
				how?: Accepted,
			): Promise<void> =>
				between(async () => {
					const end = period.endOf(receipts, how);
					if (!end) throw new Error("No receipt of this period");
					await finishTakenIn();
					const lacks = period.lacks(receipts);
					await period.setBeside(await keepBeside(given, { end, lacks }));
				}),
			settleKnown: (receipts: readonly Receipt[]) =>
				between(() => period.settleKnown(receipts)),
			async startOver(
				receipts: readonly Receipt[],
				how?: Accepted,
			): Promise<boolean> {
				let isDone = false;
				await between(async () => {
					// Checked where the rows are dropped, whatever the host asked before.
					const said = period.read(receipts);
					isDone = said !== null && period.isEnded(receipts, how);
					if (!said || !isDone) return;
					await finishTakenIn();
					await period.leave(said, receipts);
				});
				return isDone;
			},
			async raiseHead(): Promise<boolean> {
				await core.step(core.upToDate);
				let from = naming.ownCount();
				const { status } = await inTurn(() => {
					from = naming.ownCount();
					return start(from);
				});
				return status === "ok" && naming.isRaised(from);
			},
		},
	};
}
