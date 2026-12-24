// The protected store: what a screen reads and writes on a protected account.
// A read or a write needs no lease: it runs on the view, and a write only adds
// to the list of actions. Syncing is in sync.ts.

import { toBase64Url } from "@retrospend/crypto";
import type { Entry } from "./action-log";
import { Locked, openCore } from "./core";
import { editOf, fieldsNow } from "./edits";
import type { Held } from "./held";
import { EMPTY_PLAN, fits, planned } from "./plan";
import { BrokenRun, newPass, refuse } from "./runner";
import { createSync, TOO_LARGE } from "./sync";
import type { Host, Issue, Outcome, ProtectedStore } from "./types";

const NOT_READY = refuse("not_ready", 503);
/** Room for the head record of an account with many phones, when a write is measured. */
const HEAD_ROOM = planned({ phones: { x: "x".repeat(4096) } }).bytes;

export async function openProtectedStore(host: Host): Promise<ProtectedStore> {
	const core = await openCore(host);
	const { log, held, rows, runner, keys } = core;
	const { sync, between } = createSync(core);

	/** A step for a screen. It needs the keys and the rows. */
	const answer = (work: () => Promise<Outcome>): Promise<Outcome> =>
		core
			.step(() => runner.startingOver(work))
			.catch((error) => {
				if (error instanceof Locked) return refuse("locked", 423);
				if (error instanceof BrokenRun) return refuse("internal", 500);
				throw error;
			});

	/** Makes the database hold the view, or says why it cannot. Changes no store. */
	async function open(): Promise<Outcome | null> {
		keys();
		if (core.isStale() || (await core.lease.othersWrote())) await core.reload();
		await log.catchUp();
		const vault = held.feed().vault;
		if (!core.ready() || vault !== core.idOfHead()) return NOT_READY;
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
			const closed = await open();
			if (closed) return closed;
			const tx = rows.begin();
			try {
				const at = new Date(host.now()).toISOString();
				const undoes = runner.undoneBy(call.input);
				const input = runner.withNewestToken(call.input, undoes, newPass());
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
			const { outcome, changes, times } = await runner.run(made, newPass());
			if (!outcome.ok) return outcome;
			const plan = core.added(EMPTY_PLAN, changes, times);
			if ("code" in plan) return { ok: false, error: plan };
			if (!fits(plan, HEAD_ROOM)) return { ok: false, error: TOO_LARGE };
			// Work the phone found already done.
			if (action.job && plan.writes.size === 0) return outcome;
			const saw = made.saw ?? runner.prints(made.undoes, changes);
			kept = await log.add({ ...made, ...(saw ? { saw } : {}), outcome });
			return kept ? outcome : null;
		} finally {
			if (kept) {
				rows.commit(tx);
				core.viewRan(log.entries.get(action.key)?.n ?? 0);
				core.changed();
			} else rows.rollback(tx);
		}
	}

	async function perform(
		make: () => Promise<Omit<Entry, "n" | "outcome">>,
	): Promise<Outcome> {
		for (;;) {
			const closed = await open();
			if (closed) return closed;
			const made = await make();
			const known = log.entries.get(made.action.key);
			const outcome = known ? known.outcome : await attempt(made);
			if (outcome) return outcome;
		}
	}

	const write: ProtectedStore["write"] = (action) =>
		answer(async () => {
			const known = log.entries.get(action.key);
			if (known) return known.outcome;
			const issue = log.issues.get(action.key);
			if (issue?.kind === "refused") return { ok: false, error: issue.error };
			const zone = host.timeZone();
			const edit = editOf(action.route);
			return perform(async () => {
				const base =
					edit && (await fieldsNow(edit, rows.db(), action.input, zone));
				const undoes = runner.undoneBy(action.input);
				return {
					action,
					zone,
					...(base ? { base } : {}),
					...(undoes ? { undoes } : {}),
				};
			});
		});

	// ── Issues ──────────────────────────────────────────────────────────────

	/** The server has a version this phone could not take in and may never have seen. */
	const cannotRead = (issue: Issue) =>
		issue.kind === "unreadable" ||
		issue.kind === "altered" ||
		issue.kind === "withheld";

	/** Changes a record that has a problem, when it still has it. */
	const amend = (
		id: string,
		change: (record: Held, problem: Issue) => Promise<void>,
	) =>
		between(async () => {
			const [record, problem] = [held.records.get(id), held.problems.get(id)];
			if (record && problem) await change(record, problem);
		});

	const retry: ProtectedStore["retry"] = async (id) => {
		if (held.problems.has(id)) {
			await amend(id, (record, problem) =>
				cannotRead(problem)
					? held.startOver()
					: held.commit(new Map([[id, { ...record, send: true }]])),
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
			const made = issue.entry ?? {
				action: issue.action,
				zone: host.timeZone(),
			};
			const outcome = await perform(async () => made);
			if (outcome.ok) await log.dropIssue(id);
			return outcome;
		});
	};

	const discard: ProtectedStore["discard"] = async (id) => {
		if (!held.problems.has(id)) {
			await core.step(() => log.dropIssue(id));
			return core.changed();
		}
		await amend(id, async (record, problem) => {
			const settled = new Map([[id, null]]);
			// An unreadable version is set aside; else the server's copy is taken.
			if (cannotRead(problem))
				return held.commit(
					new Map([[id, { ...record, aside: record.s }]]),
					settled,
				);
			await held.startOver(settled, settled);
			if (id === core.idOfHead()) await log.setVault({ head: id, mark: 0 });
			rows.forget();
		});
	};

	return {
		read,
		write,
		sync,
		report: async (action, error) => {
			await core.step(() =>
				log.list({ id: action.key, kind: "refused", action, error }),
			);
			core.changed();
		},
		issues: async () => [...held.problems.values(), ...log.issues.values()],
		retry,
		discard,
		notes: log.notes,
		onChange: core.onChange,
	};
}
