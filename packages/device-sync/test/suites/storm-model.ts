/**
 * What the random rounds hold every phone to, by content and not by id or
 * version: a restored server gives the same numbers out again.
 *
 * - Rows: whatever a phone held as confirmed is there, was changed by somebody
 *   who had it, is listed, or was decided on by the person.
 * - Balances: what an account held before its legs is what it was at the start,
 *   or what it was when the person last said that a balance is right. While its
 *   question is open nobody vouches for it.
 */
import { canonicalJson, type Json } from "@retrospend/crypto";
import type { Batch } from "../../src/action-log";
import type { Aside } from "../../src/aside";
import { timeOf } from "../../src/edits";
import { headId, type Payload, recordId } from "../../src/records";
import { START_BALANCE } from "../ledger";
import { type Phone, p, type World } from "../world";

/** Columns nobody types: they follow from other rows, or say when it was written. */
const UNTYPED: Readonly<Record<string, readonly string[]>> = {
	AssetAccount: ["balance", "countedUnits"],
	AssetSnapshot: ["balance", "balanceInUSD"],
	BudgetBook: ["dirtyFromMonth", "lastOpenedAt"],
};
const STAMPS: readonly string[] = ["createdAt", "updatedAt", "version"];
/** The phones make these again from other rows. */
const MADE_AGAIN: readonly unknown[] = ["MonthClose", "BudgetRowValue"];

type Row = Record<string, Json>;
type Times = Record<string, string>;
const rowOf = (payload: Payload | null | undefined) =>
	(payload?.row as Row | undefined) ?? null;
const timesOf = (payload: Payload | null | undefined) =>
	(payload?.times ?? {}) as Times;

/** What a record says; "" when there is no such row. */
function contentOf(payload: Payload | null | undefined): string {
	const row = rowOf(payload);
	if (!row) return "";
	const skip = [...STAMPS, ...(UNTYPED[String(payload?.table)] ?? [])];
	return canonicalJson(
		Object.fromEntries(Object.entries(row).filter(([c]) => !skip.includes(c))),
	);
}
/** The columns somebody typed in which two versions differ. */
function columnsApart(a: Payload, b: Payload | null | undefined): string[] {
	const [mine, theirs] = [rowOf(a) ?? {}, rowOf(b) ?? {}];
	const skip = [...STAMPS, ...(UNTYPED[String(a.table)] ?? [])];
	return Object.keys(mine).filter(
		(c) =>
			!skip.includes(c) &&
			canonicalJson(mine[c] ?? null) !== canonicalJson(theirs[c] ?? null),
	);
}
/** One version of a record, whatever marks it carries. */
const printOf = ({ row, times, deleted, id }: Payload) =>
	canonicalJson({
		row: row ?? null,
		times: times ?? null,
		gone: deleted ? (id ?? null) : null,
	});

/** A leg a phone had, and let go of as the expense or transfer it is part of was deleted: only that says whose balance it moved. */
const wentWithWhole = (payload: Payload) =>
	payload.deleted === true && payload.accountId !== undefined;

/** Which contents each version of each record was made from. */
export function createLineage() {
	const versions = new Map<string, Set<string>>();
	/** All that was ever in each record. */
	const contents = new Map<string, Set<string>>();
	/** What the server has of each record, also of one nobody can read. */
	let server = new Map<string, string>();
	const key = (id: string, payload: Payload) => `${id}:${printOf(payload)}`;

	function put(id: string, payload: Payload, from: Iterable<string>): void {
		const name = key(id, payload);
		const known = versions.get(name) ?? new Set();
		versions.set(name, new Set([...known, ...from, contentOf(payload)]));
		server.set(id, name);
		contents.set(id, (contents.get(id) ?? new Set()).add(contentOf(payload)));
	}
	return {
		wrote(id: string, payload: Payload, version: number): void {
			const { at } = (payload.mended ?? {}) as { at?: number };
			const own = versions.get(key(id, payload));
			const base = versions.get(server.get(id) ?? "") ?? [];
			// A copy that was put back knows nothing of what it went over.
			const copy = own ?? (wentWithWhole(payload) ? contents.get(id) : null);
			put(id, payload, at === version ? (copy ?? []) : base);
		},
		/** What of `now` the server has when a backup is taken, to be given back with it. */
		backup: () => new Map(server),
		restored(before: Map<string, string>) {
			server = new Map(before);
		},
		/** Whether `now` was made by somebody who had `had`, or changed later what `had` changed. */
		covers(id: string, had: Payload, now: Payload | null | undefined): boolean {
			const before = contentOf(had);
			if (before === contentOf(now)) return true;
			if (now && versions.get(key(id, now))?.has(before)) return true;
			if (now && wentWithWhole(now)) return true;
			return isLater(had, now);
		},
	};
}
export type Lineage = ReturnType<typeof createLineage>;

/** The later change of one field stays, also when neither knew of the other. */
function isLater(had: Payload, now: Payload | null | undefined): boolean {
	const [before, after] = [rowOf(had), rowOf(now)];
	const [mine, theirs] = [timesOf(had), timesOf(now)];
	if (!before || !after) return !!now && (theirs.row ?? "") > (mine.row ?? "");
	const table = String(had.table);
	return columnsApart(had, now).every((c) => {
		const changed = timeOf(table, c, mine);
		return changed === "" || timeOf(table, c, theirs) >= changed;
	});
}

interface Stored {
	p: Payload | null;
	bad?: string;
	fix?: string;
	theirs?: Payload;
}
/** The records a phone holds, once it has them all. */
async function heldBy(phone: Phone): Promise<Map<string, Stored> | null> {
	const [feed] = await phone.cache().entries("feed");
	if (!feed || !JSON.parse(feed[1]).complete) return null;
	return new Map(
		(await phone.cache().entries("record:")).map(([key, text]) => [
			key.slice("record:".length),
			JSON.parse(text) as Stored,
		]),
	);
}
const asidesOf = async (phone: Phone) =>
	(await phone.actions.entries("aside:")).flatMap(
		([, text]) => (JSON.parse(text) as Aside).rows,
	);

type Rows = readonly Aside["rows"][number][];
interface Lost {
	id: string;
	had: Payload;
}
/**
 * Faults that are written down and open: docs/roadmap/e2ee-sync-restore-faults.md,
 * by number. A round that meets one says so and goes on, so nothing hides
 * behind it. Each is told by its exact shape; whoever fixes one takes it out.
 */
export const FAULTS = {
	/** Nobody edited the row since protection was turned on, and somebody gave it up after a restore. */
	untimed: "1, a row without times is given up after a restore and not listed",
	/** The action is marked as sent, and is in no upload the server ever stored. */
	dropped: "2, a write is dropped as if it was sent",
	/** Its refusal is listed, and the action is in the journal all the same. */
	refused: "3, a write that is stored is listed as refused",
};

/** What each phone once held, and what of it is still owed to the person. `meets`: a fault that is known. */
export function createWatch(
	w: World,
	lineage: Lineage,
	meets: (what: string) => void,
) {
	const seen = new Map<Phone, Map<string, Payload>>();
	const owing = new Map<Phone, Map<string, Lost>>();
	/** Contents the person let go of, or wants back, whoever asked them. */
	const decided = new Set<string>();
	const nameOf = ({ id, had }: Lost) => `${id}:${contentOf(had)}`;
	const owedBy = (phone: Phone) => {
		const known = owing.get(phone) ?? new Map<string, Lost>();
		owing.set(phone, known);
		return known;
	};
	const isListed = (rows: Rows, { id, had }: Lost) =>
		rows.some(
			({ record, table, mine }) =>
				record === id &&
				contentOf(mine && ({ table, row: mine } as Payload)) === contentOf(had),
		);
	const say = ({ id, had }: Lost, now: Payload | null | undefined) => {
		const apart = columnsApart(had, now).map(
			(c) => `${c} ${rowOf(had)?.[c]} is ${rowOf(now)?.[c]}`,
		);
		const what = !rowOf(had)
			? "a deletion, and it is back"
			: !rowOf(now)
				? "a row, and it is gone"
				: apart.join(", ");
		return `${String(had.table)} ${id.slice(0, 4)}: ${what}; its times ${canonicalJson(timesOf(had))}, now ${canonicalJson(timesOf(now))}`;
	};

	return {
		/** After every sync. `isDeciding`: the person just chose the server's rows. */
		async look(phone: Phone, isDeciding = false): Promise<string | null> {
			const held = await heldBy(phone);
			if (!held) return null;
			const owed = owedBy(phone);
			const now = new Map<string, Payload>();
			for (const [id, { p: payload }] of held)
				if (payload && !payload.givenUp && id !== headId(p, w.keys))
					if (!MADE_AGAIN.includes(payload.table)) now.set(id, payload);
			for (const [id, had] of seen.get(phone) ?? [])
				if (!lineage.covers(id, had, now.get(id)))
					owed.set(nameOf({ id, had }), { id, had });
			seen.set(phone, now);
			const listed = await asidesOf(phone);
			for (const [name, lost] of owed) {
				if (lineage.covers(lost.id, lost.had, now.get(lost.id)))
					owed.delete(name);
				else if (isListed(listed, lost)) continue;
				else if (isDeciding) {
					decided.add(name);
					owed.delete(name);
				} else if (
					held.get(lost.id)?.p?.givenUp === true &&
					rowOf(lost.had) &&
					!timesOf(lost.had).row
				) {
					meets(FAULTS.untimed);
					owed.delete(name);
				} else return `lost without a word: ${say(lost, now.get(lost.id))}`;
			}
			return null;
		},
		/** The person kept or dropped these rows. */
		decide(phone: Phone, rows: Rows): void {
			const owed = owedBy(phone);
			for (const [name, { id }] of owed)
				if (rows.some((r) => r.record === id)) owed.delete(name);
			for (const { record, table, mine } of rows)
				decided.add(
					`${record}:${contentOf(mine && ({ table, row: mine } as Payload))}`,
				);
		},
		/** They were kept, and that was taken back: they are listed as before. */
		owesAgain(phone: Phone, rows: Rows): void {
			for (const { record: id, table, rowId, mine } of rows) {
				const had = (
					mine ? { table, row: mine } : { table, id: rowId, deleted: true }
				) as Payload;
				owedBy(phone).set(nameOf({ id, had }), { id, had });
				decided.delete(nameOf({ id, had }));
			}
		},
		/** Its cache is gone, and what was only in there cannot come back. */
		forget: (phone: Phone) => void seen.delete(phone),
		/** Whether a receipt of `from` may let `phone` drop everything. `isTakenBack`: a row the person was told is undone. */
		async mayDrop(
			from: Phone,
			phone: Phone,
			all: readonly Phone[],
			isTakenBack: (row: Row) => boolean,
		): Promise<string | null> {
			const [here, there] = [await heldBy(from), await heldBy(phone)];
			if (!here || !there) return null;
			const listed = (await Promise.all(all.map(asidesOf))).flat();
			for (const [id, { p: had }] of there) {
				if (!had || had.givenUp || id === headId(p, w.keys)) continue;
				if (MADE_AGAIN.includes(had.table)) continue;
				const lost = { id, had };
				const now = here.get(id)?.p;
				if (lineage.covers(id, had, now) || isListed(listed, lost)) continue;
				const row = rowOf(had);
				if (row && !rowOf(now) && isTakenBack(row)) continue;
				if (!decided.has(nameOf(lost)))
					return `a receipt lets go of ${say(lost, now)}`;
			}
			return null;
		},
	};
}

// ── What became of the writes ─────────────────────────────────────────────

/** What the phones' journals say of each action, beside what the server ever stored. */
export function createJournal() {
	/** The actions of each upload that was tried. */
	const tried = new Map<string, readonly string[]>();
	const stored = new Set<string>();
	const entriesOf = async (phone: Phone) =>
		(await phone.actions.entries("action:")).flatMap(([, text]) => {
			const { action, sentAt } = JSON.parse(text);
			return action ? [{ key: String(action.key), isSent: !!sentAt }] : [];
		});
	return {
		/** Before an upload leaves, and after every sync. */
		async read(phone: Phone): Promise<void> {
			for (const [, text] of await phone.actions.entries("batch:")) {
				const { id, settles } = JSON.parse(text) as Batch;
				tried.set(
					id,
					settles.map(({ key }) => key),
				);
			}
		},
		/** The server stored this upload, by the names its head gives. */
		stored(head: Payload): void {
			for (const id of Object.values((head.phones ?? {}) as Payload))
				stored.add(String(id));
		},
		/** Whether one of these is marked as sent though no upload that was stored had it. */
		async isDropped(
			phones: readonly Phone[],
			keys: readonly string[],
		): Promise<boolean> {
			const all = (await Promise.all(phones.map(entriesOf))).flat();
			const isIn = (key: string, isStored: boolean) =>
				[...tried].some(
					([id, of]) => stored.has(id) === isStored && of.includes(key),
				);
			return all.some(
				({ key, isSent }) =>
					isSent && keys.includes(key) && isIn(key, false) && !isIn(key, true),
			);
		},
		/** Whether an action that was refused is one of the journal still, or again. */
		isKept: async (phones: readonly Phone[], key: string) =>
			(await Promise.all(phones.map(entriesOf)))
				.flat()
				.some((entry) => entry.key === key),
	};
}

// ── Balances ──────────────────────────────────────────────────────────────

const LIABILITY = "LIABILITY_";
/** What each account held before its legs, typed ones counted, as a phone has it confirmed. */
function basesIn(held: ReadonlyMap<string, Stored>): Map<string, string> {
	const rows = [...held.values()].map((r) => r.p);
	const of = (table: string) =>
		rows.flatMap((r) =>
			r?.table === table && rowOf(r) ? [rowOf(r) as Row] : [],
		);
	const legs = of("AccountLeg");
	return new Map(
		of("AssetAccount").map((account) => {
			const sign = String(account.type).startsWith(LIABILITY) ? -1 : 1;
			const moved = legs
				.filter((leg) => leg.accountId === account.id)
				.reduce((sum, leg) => sum + Number(leg.amount), 0);
			const base = Number(account.balance) - sign * moved;
			return [String(account.id), base.toFixed(2)];
		}),
	);
}

export function createBalances(w: World) {
	const known = new Map<string, Set<string>>();
	/** The accounts whose balance was typed on a phone, once each, until it has sent that. */
	const typed = new Map<Phone, string[]>();
	/** What became right only because somebody typed it. */
	const byTyping = new Map<string, string[]>();
	const accept = (account: string, base: string | undefined) => {
		if (base === undefined) return;
		const bases = known.get(account) ?? new Set([START_BALANCE.toFixed(2)]);
		known.set(account, bases.add(base));
	};
	const isAsked = (held: ReadonlyMap<string, Stored>, account: string) =>
		held.get(recordId(p, w.keys, "AssetAccount", account))?.p?.check === true;

	const isUnread = (held: ReadonlyMap<string, Stored>, account: string) =>
		!!held.get(recordId(p, w.keys, "AssetAccount", account))?.bad;

	return {
		/** The person says on this phone that the balance is right as it is there. */
		async confirmed(phone: Phone, account: string): Promise<void> {
			const held = await heldBy(phone);
			if (held) accept(account, basesIn(held).get(account));
		},
		/** The person types a balance: it is right on whatever the rows are when it is sent. */
		typed(phone: Phone, account: string): void {
			typed.set(phone, [...(typed.get(phone) ?? []), account]);
		},
		/** And takes that back: it is as doubtful as before. */
		untyped(phone: Phone, account: string): void {
			const waiting = typed.get(phone) ?? [];
			const at = waiting.indexOf(account);
			if (at >= 0)
				typed.set(
					phone,
					waiting.filter((_, n) => n !== at),
				);
			else known.get(account)?.delete(byTyping.get(account)?.pop() ?? "");
		},
		/** After every sync and at every receipt, unless there is a record nobody here could read: it may be a leg. */
		async look(phone: Phone): Promise<string | null> {
			const held = await heldBy(phone);
			if (!held) return null;
			const isWaitingFor = (id: string, { p: payload, bad }: Stored) =>
				id !== headId(p, w.keys) &&
				(payload
					? payload.givenUp === true ||
						(!!bad && payload.table === "AccountLeg")
					: !!bad);
			for (const [id, r] of held) if (isWaitingFor(id, r)) return null;
			const isWaiting = (await phone.actions.entries("action:")).some(
				([, text]) => {
					const { action, sentAt } = JSON.parse(text);
					return action && !sentAt;
				},
			);
			for (const [account, base] of basesIn(held)) {
				if (isAsked(held, account) || isUnread(held, account)) continue;
				const bases = known.get(account) ?? new Set([START_BALANCE.toFixed(2)]);
				if (bases.has(base)) continue;
				if (typed.get(phone)?.includes(account)) {
					accept(account, base);
					byTyping.set(account, [...(byTyping.get(account) ?? []), base]);
				} else
					return `the balance of ${account.slice(0, 4)} is off without a word: ${base} before its legs, and never ${[...bases]}`;
			}
			if (!isWaiting) typed.delete(phone);
			return null;
		},
	};
}
