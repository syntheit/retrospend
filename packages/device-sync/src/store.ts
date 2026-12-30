// The protected store: what a screen reads and writes on a protected account.
// A read or a write needs no lease: it runs on the view, and a write only adds
// to the list of actions. Syncing is in sync.ts.

import { sealedSize, toBase64Url } from "@retrospend/crypto";
import { type Entry, keepKeyOf } from "./action-log";
import type { Aside } from "./aside";
import { balancesToCheck } from "./check";
import { Locked, openCore } from "./core";
import { editOf, fieldsNow } from "./edits";
import { type Held, isApart } from "./held";
import { isKeep, isUndoKeep, KEEP_ROUTE, type KeepInput } from "./keep";
import { DiscardRefused } from "./mend";
import { listedAgain } from "./other-keeps";
import { EMPTY_PLAN, fits } from "./plan";
import { TOO_LARGE } from "./prepare";
import { BrokenRun, type Ran, refuse } from "./runner";
import { createSync } from "./sync";
import type {
	Action,
	Discarded,
	Host,
	Issue,
	Outcome,
	ProtectedStore,
} from "./types";
import { namesTakenBy, sayingUnread } from "./unread";

const NOT_READY = refuse("not_ready", 503);
const DONE: Outcome = { ok: true, value: null };
const NOT_LISTED = refuse("not_listed", 409);
/** Room for the head record of an account with many phones, when a write is measured. */
const HEAD_ROOM = sealedSize({ phones: { x: "x".repeat(6144) } });

export async function openProtectedStore(host: Host): Promise<ProtectedStore> {
	const core = await openCore(host);
	const { log, held, rows, runner, keys } = core;
	const { sync, between, takeServers, period, issues, mend } = createSync(core);

	/** A step for a screen. It needs the keys and the rows. */
	const answer = (work: () => Promise<Outcome>): Promise<Outcome> =>
		core
			.step(() => runner.startingOver(work))
			.catch((error) => {
				if (error instanceof Locked) return refuse("locked", 423);
				if (error instanceof BrokenRun) return refuse("internal", 500);
				throw error;
			});

	/** Makes the database hold the view, or says why it cannot. Changes no store. `toRead`: rows that may be incomplete will do. */
	async function open(toRead = false): Promise<Outcome | null> {
		keys();
		await core.upToDate();
		const vault = held.feed().vault;
		const isOpen = core.ready() || (toRead && core.isUnsure());
		if (!isOpen || vault !== core.idOfHead()) return NOT_READY;
		const stored = core.storedBatch();
		if (stored && !core.assumed.has(stored.id)) {
			// The app stopped before it settled this one; the next sync does.
			log.apply(stored, host.now());
			core.assumed.add(stored.id);
			rows.forget();
		}
		await core.ensureView();
		return null;
	}

	const unreadCategoryOf: ProtectedStore["unreadCategoryOf"] = async (
		model,
		id,
	) => {
		const outcome = await answer(async () => {
			const closed = await open(true);
			if (closed) return closed;
			return { ok: true, value: await runner.unreadCategoryOf(model, id) };
		});
		return outcome.ok ? (outcome.value as string | null) : null;
	};

	/** An action as it is stored, on the rows as they are now. */
	async function madeOf(action: Action): Promise<Omit<Entry, "n" | "outcome">> {
		const zone = host.timeZone();
		const edit = editOf(action.route);
		const base = edit && (await fieldsNow(edit, rows.db(), action.input, zone));
		const undoes = runner.undoneBy(action.input);
		// Stored with it: the row may be readable by the time this is sent.
		const input = base
			? await sayingUnread(edit, action.input, base, runner.isLost)
			: action.input;
		return {
			action: { ...action, input },
			zone,
			...(base ? { base } : {}),
			...(undoes ? { undoes } : {}),
		};
	}

	/** What a write would be refused with while records are missing; null when it can run, or when none is. Changes nothing. */
	async function cannotRun({
		route,
		input,
	}: Pick<Action, "route" | "input">): Promise<Outcome | null> {
		if (!core.isPartial()) return null;
		const made = await madeOf({
			key: "a dry run",
			route,
			input,
			at: new Date(host.now()).toISOString(),
			seed: toBase64Url(core.p.randomBytes(32)),
		});
		const tx = rows.begin();
		try {
			const { outcome, changes, times } = await runner.run(made, core.onView());
			if (!outcome.ok) return outcome;
			const plan = core.added(EMPTY_PLAN, changes, times, made);
			return "code" in plan ? { ok: false, error: plan } : null;
		} finally {
			rows.rollback(tx);
		}
	}

	const read: ProtectedStore["read"] = (call) =>
		answer(async () => {
			const closed = await open(true);
			if (closed) return closed;
			const refused = call.previews && (await cannotRun(call.previews));
			if (refused) return refused;
			const tx = rows.begin();
			try {
				const undoes = runner.undoneBy(call.input);
				const input = runner.withNewestToken(call.input, undoes, core.onView());
				if (core.isPartial()) {
					// As the write has them that a preview is of.
					const standIns = await runner.standIn(input, undoes);
					rows.loosen();
					rows.db().load(standIns);
				}
				const at = new Date(host.now()).toISOString();
				const seed = toBase64Url(core.p.randomBytes(32));
				return await runner.handle(
					{ route: call.route, input, at, seed },
					host.timeZone(),
				);
			} finally {
				rows.rollback(tx);
			}
		});

	/** Runs an action on the view and keeps it; null when another opener's came first. */
	async function attempt(
		// What an undo takes out is listed anew, whatever an earlier run of it took.
		{ took: _took, ...made }: Omit<Entry, "n" | "outcome">,
	): Promise<Outcome | null> {
		const { action } = made;
		runner.allowAgain(action.key);
		const tx = rows.begin();
		let kept = false;
		try {
			const ran = await runner.run(made, core.onView());
			const { outcome, changes, times, took } = ran;
			if (!outcome.ok) return outcome;
			const plan = core.added(EMPTY_PLAN, changes, times, made);
			if ("code" in plan) return { ok: false, error: plan };
			if (!fits(plan, HEAD_ROOM)) return { ok: false, error: TOO_LARGE };
			// Work the phone found already done.
			if (action.job && plan.writes.size === 0) return outcome;
			// Before the undo is kept: once its rows are gone, this is all there is.
			const again = choiceAgain(made, ran);
			if (again) await log.setAside(again);
			const saw = made.saw ?? runner.prints(made.undoes, ran);
			const put = made.made ?? runner.madeBy(changes);
			const names = made.names ?? namesTakenBy(changes);
			kept = await log.add({
				...made,
				...(saw ? { saw } : {}),
				...(put ? { made: put } : {}),
				...(names ? { names } : {}),
				...(again && { took: [...took] }),
				outcome,
			});
			if (!kept) {
				// It runs again, and may be refused then.
				if (again) await log.dropAside(again.id);
				return null;
			}
			core.keep(core.onView(), action.key, ran, tx);
			return outcome;
		} finally {
			if (kept) {
				core.viewRan(log.entries.get(action.key)?.n ?? 0);
				core.changed();
			} else rows.rollback(tx);
		}
	}

	/** What the person was told of this key, whatever became of it since. */
	const told = (key: string): Outcome | undefined => {
		const issue = log.listed().find(({ id }) => id === key);
		if (issue?.kind === "refused") return { ok: false, error: issue.error };
		return log.entries.get(key)?.outcome ?? log.answers.get(key);
	};

	/** `again`: the person asks for a refused action once more, so its old answer does not count. */
	async function perform(
		key: string,
		make: () => Promise<Omit<Entry, "n" | "outcome">>,
		{ again }: { again: boolean },
	): Promise<Outcome> {
		for (;;) {
			const closed = await open();
			if (closed) return closed;
			const known = again ? log.entries.get(key)?.outcome : told(key);
			const outcome = known ?? (await attempt(await make()));
			if (outcome) return outcome;
		}
	}

	const write: ProtectedStore["write"] = (action) =>
		answer(async () => {
			const known = told(action.key);
			if (known) return known;
			return perform(action.key, () => madeOf(action), { again: false });
		});

	const answerTo: ProtectedStore["answerTo"] = async (key) => {
		let known: Outcome | undefined;
		const outcome = await answer(async () => {
			const closed = await open(true);
			if (closed) return closed;
			known = told(key);
			return { ok: true, value: null };
		});
		return outcome.ok ? (known ?? null) : outcome;
	};

	// ── Issues ──────────────────────────────────────────────────────────────

	type Kind = Issue["kind"];
	const isListed = (id: string, kind: Kind) =>
		issues().some((issue) => issue.id === id && issue.kind === kind);

	/** Changes a record that has this problem, when it still has it; false when it does not. */
	async function amend(
		id: string,
		kind: Kind,
		change: (record: Held) => Promise<void>,
	): Promise<boolean> {
		let isThere = false;
		await between(async () => {
			const record = held.records.get(id);
			isThere = held.problems.get(id)?.kind === kind;
			if (record && isThere) await change(record);
		});
		return isThere;
	}
	/** The choice a record is part of. */
	const asideWith = (record: string): Aside | undefined =>
		log
			.asides()
			.find(({ rows: lost }) =>
				lost.some((r) => core.idOf(r.table, r.rowId) === record),
			);

	const keepAction = ({
		id,
		rows: lost,
		parents,
		counts,
		asks,
		ended,
	}: Aside): Action => ({
		key: keepKeyOf(id),
		route: KEEP_ROUTE,
		input: {
			rows: lost,
			parents,
			...(counts && { counts }),
			...(asks && { asks }),
			...(ended && { ended }),
		} satisfies KeepInput,
		at: new Date(host.now()).toISOString(),
		seed: toBase64Url(core.p.randomBytes(32)),
	});
	/** Puts a choice back. It stays listed until the server has it. */
	const keep = (aside: Aside): Promise<Outcome> =>
		answer(async () => {
			await core.upToDate();
			// Another opener may have dropped it, or kept it, since this one looked.
			if (!isListed(aside.id, "set_aside")) return NOT_LISTED;
			const action = keepAction(aside);
			const made = { action, zone: host.timeZone() };
			const outcome = await perform(action.key, async () => made, {
				again: true,
			});
			core.changed();
			return outcome;
		});

	const preview: ProtectedStore["preview"] = (id) =>
		answer(async () => {
			const closed = await open();
			if (closed) return closed;
			const aside = log.asides().find((a) => a.id === id);
			if (!aside) return refuse("not_found", 404);
			if (!host.handlers.preview) return refuse("no_preview", 501);
			const [action, zone] = [keepAction(aside), host.timeZone()];
			const tx = rows.begin();
			try {
				return await host.handlers.preview(rows.db(), {
					write: async () =>
						(await runner.run({ action, zone }, core.onView())).outcome,
					at: action.at,
					userId: keys().userId,
					timeZone: zone,
				});
			} finally {
				rows.rollback(tx);
			}
		});

	/** The choice an undo takes back, as it is listed again. */
	function choiceAgain(
		{ action, undoes }: Omit<Entry, "n" | "outcome">,
		ran: Pick<Ran, "changes" | "took">,
	): Aside | null {
		if (!isUndoKeep(action.route) || !undoes) return null;
		const kept = log.entries.get(undoes.key)?.action;
		if (!kept || !isKeep(kept.route)) return null;
		return listedAgain(kept.input as KeepInput, action, ran, core);
	}

	async function retryRecord(id: string, kind: Kind): Promise<Outcome> {
		let isRead = false;
		const isThere = await amend(id, kind, async (record) => {
			isRead = !isApart(record);
			if (isRead) await held.startOver();
			else await takeServers();
		});
		if (!isThere) return NOT_LISTED;
		const aside = isRead ? undefined : asideWith(id);
		return aside ? keep(aside) : DONE;
	}

	const retry: ProtectedStore["retry"] = async (id, kind) => {
		if (held.problems.get(id)?.kind === kind) return retryRecord(id, kind);
		const aside = log.asides().find((a) => a.id === id);
		if (aside && kind === "set_aside") return keep(aside);
		return answer(async () => {
			await core.upToDate();
			if (!isListed(id, kind)) return NOT_LISTED;
			if (kind === "held") return refuse("other_period", 409);
			const issue = log.listed().find((i) => i.id === id);
			if (issue?.kind !== kind) return refuse("cannot_retry", 409);
			if (issue.kind !== "refused") {
				await log.dropIssue(id);
				return DONE;
			}
			const made = issue.entry ?? {
				action: issue.action,
				zone: host.timeZone(),
			};
			const outcome = await perform(id, async () => made, { again: true });
			if (outcome.ok) await log.dropIssue(id);
			return outcome;
		});
	};

	/** A choice that goes is the person's word on it, for the other phones as well. */
	async function letGoOfChoice({ id, rows: lost }: Aside): Promise<void> {
		// First: a crash in between lists it once more, and says it once.
		await mend.sayDecided(lost);
		await log.dropAside(id);
	}

	/** Lets go of the problem of a record, as its `discarding` says. */
	async function discardRecord(id: string, kind: Kind): Promise<boolean> {
		let refused = false;
		const isThere = await amend(id, kind, async (record) => {
			const to = mend.discardingOf(id, kind);
			if (to === "refused") refused = true;
			else if (to !== "takes_servers") await mend.letGo(id, record);
			else {
				// Where nothing proves the vault the line may not even have a name, and
				// this takes the server's copy of every record: what was lost with this
				// one is listed like the rest, for the person to keep or discard.
				const isProven = core.isSound();
				await takeServers();
				const aside = isProven && asideWith(id);
				if (aside) await letGoOfChoice(aside);
			}
			rows.forget();
		});
		if (refused) throw new DiscardRefused(kind);
		return isThere;
	}

	/** The person says that the balance of an account is right: the one they saw, which a task that heard of a restore may have replaced since. One whose record has a problem of its own waits for that. */
	async function confirm(id: string, seen?: string): Promise<Discarded> {
		let [answer, isRefused]: [Discarded, boolean] = ["not_listed", false];
		await between(async () => {
			const record = held.records.get(id);
			const asked = balancesToCheck(core).find((issue) => issue.id === id);
			[answer, isRefused] = ["not_listed", false];
			if (!record || !asked) return;
			isRefused = asked.discarding === "refused";
			answer = asked.seen === seen ? "done" : "changed_since";
			if (answer === "done" && !isRefused) await mend.confirm(id, record);
		});
		if (isRefused) throw new DiscardRefused("check_balance");
		return answer;
	}

	/** Lets go of something of the list, when it is still there. In turn, so other openers hear of it. */
	async function drop(
		id: string,
		kind: Kind,
		work: () => Promise<void>,
	): Promise<boolean> {
		let isThere = false;
		await between(async () => {
			isThere = isListed(id, kind);
			if (isThere) await work();
		});
		return isThere;
	}

	async function letGoOf(id: string, kind: Kind): Promise<boolean> {
		if (held.problems.get(id)?.kind === kind) return discardRecord(id, kind);
		if (kind === "unproven" && isListed(id, kind))
			throw new DiscardRefused(kind);
		if (kind === "held") return drop(id, kind, () => core.dropPending(id));
		if (kind === "set_aside")
			return drop(id, kind, async () => {
				const aside = log.asides().find((a) => a.id === id);
				if (aside) await letGoOfChoice(aside);
			});
		return drop(id, kind, () => log.dropIssue(id));
	}
	const discard: ProtectedStore["discard"] = async (id, kind, seen) => {
		const answer =
			kind === "check_balance"
				? await confirm(id, seen)
				: (await letGoOf(id, kind))
					? "done"
					: "not_listed";
		core.changed();
		return answer;
	};

	return {
		read,
		unreadCategoryOf,
		write,
		answerTo,
		sync,
		report: async (action, error) => {
			const issue: Issue = { id: action.key, kind: "refused", action, error };
			await core.step(() => log.list(issue));
			core.changed();
		},
		issues: async () => issues(),
		isPartial: () => core.step(async () => core.isPartial()),
		isUnsure: () => core.step(async () => core.isUnsure()),
		isUnread: () => core.step(async () => core.isUnread()),
		retry,
		preview,
		discard,
		notes: log.notes,
		period,
		onChange: core.onChange,
	};
}
