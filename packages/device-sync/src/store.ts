// The protected store: what a screen reads and writes on a protected account.
// A read or a write needs no lease: it runs on the view, and a write only adds
// to the list of actions. Syncing is in sync.ts.

import { toBase64Url } from "@retrospend/crypto";
import { type Entry, keepKeyOf } from "./action-log";
import type { Aside } from "./aside";
import { Locked, openCore } from "./core";
import { editOf, fieldsNow } from "./edits";
import { type Held, isApart } from "./held";
import { KEEP_ROUTE, type KeepInput } from "./keep";
import { DiscardRefused } from "./mend";
import { EMPTY_PLAN, fits, planned } from "./plan";
import { TOO_LARGE } from "./prepare";
import { BrokenRun, refuse } from "./runner";
import { createSync } from "./sync";
import type { Action, Host, Issue, Outcome, ProtectedStore } from "./types";

const NOT_READY = refuse("not_ready", 503);
const DONE: Outcome = { ok: true, value: null };
/** Room for the head record of an account with many phones, when a write is measured. */
const HEAD_ROOM = planned({ phones: { x: "x".repeat(6144) } }).bytes;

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
		const isOpen = core.ready() || (toRead && core.isPartial());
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

	const read: ProtectedStore["read"] = (call) =>
		answer(async () => {
			const closed = await open(true);
			if (closed) return closed;
			const tx = rows.begin();
			try {
				const at = new Date(host.now()).toISOString();
				const undoes = runner.undoneBy(call.input);
				const input = runner.withNewestToken(call.input, undoes, core.onView());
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
		made: Omit<Entry, "n" | "outcome">,
	): Promise<Outcome | null> {
		const { action } = made;
		runner.allowAgain(action.key);
		const tx = rows.begin();
		let kept = false;
		try {
			const ran = await runner.run(made, core.onView());
			const { outcome, changes, times } = ran;
			if (!outcome.ok) return outcome;
			const plan = core.added(EMPTY_PLAN, changes, times);
			if ("code" in plan) return { ok: false, error: plan };
			if (!fits(plan, HEAD_ROOM)) return { ok: false, error: TOO_LARGE };
			// Work the phone found already done.
			if (action.job && plan.writes.size === 0) return outcome;
			const saw = made.saw ?? runner.prints(made.undoes, changes);
			const put = made.made ?? runner.madeBy(changes);
			kept = await log.add({
				...made,
				...(saw ? { saw } : {}),
				...(put ? { made: put } : {}),
				outcome,
			});
			if (!kept) return null;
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
		const issue = log.issues.get(key);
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
			const zone = host.timeZone();
			const edit = editOf(action.route);
			const known = told(action.key);
			if (known) return known;
			const make = async () => {
				const base =
					edit && (await fieldsNow(edit, rows.db(), action.input, zone));
				const undoes = runner.undoneBy(action.input);
				return {
					action,
					zone,
					...(base ? { base } : {}),
					...(undoes ? { undoes } : {}),
				};
			};
			return perform(action.key, make, { again: false });
		});

	// ── Issues ──────────────────────────────────────────────────────────────

	/** Changes a record that has a problem, when it still has it. */
	const amend = (
		id: string,
		change: (record: Held, problem: Issue) => Promise<void>,
	) =>
		between(async () => {
			const [record, problem] = [held.records.get(id), held.problems.get(id)];
			if (record && problem) await change(record, problem);
		});
	/** The choice a record is part of. */
	const asideWith = (record: string): Aside | undefined =>
		log
			.asides()
			.find(({ rows: lost }) => lost.some((r) => r.record === record));

	/** Puts a choice back. It stays listed until the server has it. */
	const keep = (aside: Aside): Promise<Outcome> =>
		answer(async () => {
			const input: KeepInput = { rows: aside.rows, parents: aside.parents };
			const action: Action = {
				key: keepKeyOf(aside.id),
				route: KEEP_ROUTE,
				input,
				at: new Date(host.now()).toISOString(),
				seed: toBase64Url(core.p.randomBytes(32)),
			};
			const made = { action, zone: host.timeZone() };
			const outcome = await perform(action.key, async () => made, {
				again: true,
			});
			core.changed();
			return outcome.ok ? DONE : outcome;
		});

	async function retryRecord(id: string): Promise<Outcome> {
		const record = held.records.get(id);
		if (!record || !isApart(record)) {
			await amend(id, () => held.startOver());
			return DONE;
		}
		await amend(id, takeServers);
		const aside = asideWith(id);
		return aside ? keep(aside) : DONE;
	}

	const retry: ProtectedStore["retry"] = async (id) => {
		if (held.problems.has(id)) return retryRecord(id);
		const aside = log.asides().find((a) => a.id === id);
		if (aside) return keep(aside);
		if (isHeld(id)) return refuse("other_period", 409);
		return answer(async () => {
			const issue = log.issues.get(id);
			if (!issue) return refuse("not_found", 404);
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

	const isHeld = (id: string) =>
		issues().some((issue) => issue.kind === "held" && issue.id === id);

	/** Lets go of the problem of a record, as its `discarding` says. */
	async function discardRecord(id: string): Promise<void> {
		let refused: Issue["kind"] | undefined;
		await amend(id, async (record, { kind }) => {
			const to = mend.discardingOf(id, kind);
			if (to === "refused") refused = kind;
			else if (to !== "takes_servers") await mend.letGo(id, record);
			else {
				await takeServers();
				const aside = asideWith(id);
				if (aside) await log.dropAside(aside.id);
			}
			rows.forget();
		});
		if (refused) throw new DiscardRefused(refused);
	}

	const discard: ProtectedStore["discard"] = async (id) => {
		if (isHeld(id)) return between(() => core.dropPending(id));
		if (held.problems.has(id)) return discardRecord(id);
		const isAside = log.asides().some((a) => a.id === id);
		await core.step(() => (isAside ? log.dropAside(id) : log.dropIssue(id)));
		core.changed();
	};

	return {
		read,
		write,
		sync,
		report: async (action, error) => {
			const issue: Issue = { id: action.key, kind: "refused", action, error };
			await core.step(() => log.list(issue));
			core.changed();
		},
		issues: async () => issues(),
		isPartial: () => core.step(async () => core.isPartial()),
		retry,
		discard,
		notes: log.notes,
		period,
		onChange: core.onChange,
	};
}
