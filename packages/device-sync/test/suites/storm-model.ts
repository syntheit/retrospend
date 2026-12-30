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
import { recordSpec } from "@retrospend/api-contract/protection-inventory";
import { canonicalJson, type Json } from "@retrospend/crypto";
import type { Aside } from "../../src/aside";
import { timeOf } from "../../src/edits";
import { headId, type Payload, recordId } from "../../src/records";
import { START_BALANCE } from "../ledger";
import { type Phone, p, type World } from "../world";

/** Columns nobody types: they follow from other rows, or say when it was written. */
export const UNTYPED: Readonly<Record<string, readonly string[]>> = {
	AssetAccount: ["balance", "countedUnits"],
	AssetSnapshot: ["balance", "balanceInUSD"],
	BudgetBook: ["dirtyFromMonth", "lastOpenedAt"],
};
export const STAMPS: readonly string[] = ["createdAt", "updatedAt", "version"];
/** The phones make these again from other rows. */
export const MADE_AGAIN: readonly unknown[] = ["MonthClose", "BudgetRowValue"];

type Row = Record<string, Json>;
type Times = Record<string, string>;
const rowOf = (payload: Payload | null | undefined) =>
	(payload?.row as Row | undefined) ?? null;
const timesOf = (payload: Payload | null | undefined) =>
	(payload?.times ?? {}) as Times;

/** What a record says; "" when there is no such row. */
export function contentOf(payload: Payload | null | undefined): string {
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
	payload.deleted === true && payload.check === true;

/** What the server has of each record, and which write that was, of all there were. */
type OnServer = Map<string, { name: string; n: number }>;

/** Which contents each version of each record was made from. */
export function createLineage() {
	const versions = new Map<string, Set<string>>();
	/** All that was ever in each record. */
	const contents = new Map<string, Set<string>>();
	/** The contents each content was made from, whatever version it was. */
	const made = new Map<string, Set<string>>();
	/**
	 * What the write that makes a row said each time it was sent, by its time. It
	 * is sent again when a restore took it, with the edits its phone made since,
	 * and whoever deletes that has all it said before.
	 */
	const firsts = new Map<string, Set<string>>();
	/** Records of which an older copy went back, by a phone that knew of a newer one. */
	const gaps = new Set<string>();
	/** Also of one nobody can read. */
	let server: OnServer = new Map();
	/** The writes so far, of every phone. A restore takes none back. */
	let writes = 0;
	const key = (id: string, payload: Payload) => `${id}:${printOf(payload)}`;

	function put(id: string, payload: Payload, from: Iterable<string>): void {
		const name = key(id, payload);
		const known = versions.get(name) ?? new Set();
		versions.set(name, new Set([...known, ...from, contentOf(payload)]));
		const content = `${id}:${contentOf(payload)}`;
		made.set(content, new Set([...(made.get(content) ?? []), ...from]));
		server.set(id, { name, n: ++writes });
		contents.set(id, (contents.get(id) ?? new Set()).add(contentOf(payload)));
	}
	function sentBefore(id: string, payload: Payload): Iterable<string> {
		const at = timesOf(payload).row;
		if (!rowOf(payload) || !at) return [];
		const name = `${id}:${at}`;
		const before = firsts.get(name) ?? new Set();
		firsts.set(name, new Set([...before, contentOf(payload)]));
		return before;
	}
	return {
		wrote(id: string, payload: Payload, version: number): void {
			const { at, gap } = (payload.mended ?? {}) as {
				at?: number;
				gap?: unknown;
			};
			if (gap !== undefined) gaps.add(id);
			const own = versions.get(key(id, payload));
			const base =
				versions.get(server.get(id)?.name ?? "") ?? sentBefore(id, payload);
			// A copy that was put back knows nothing of what it went over.
			const copy = own ?? (wentWithWhole(payload) ? contents.get(id) : null);
			put(id, payload, at === version ? (copy ?? []) : base);
		},
		/** What of `now` the server has when a backup is taken, to be given back with it. */
		backup: (): OnServer => new Map(server),
		restored(before: OnServer) {
			server = new Map(before);
		},
		/** Whether the server has a row there now, readable or not. */
		isThere: (id: string) =>
			!(server.get(id)?.name ?? '"row":null').includes('"row":null'),
		/** Whether an older copy of it ever went back while a newer one was missed. */
		hadGap: (id: string) => gaps.has(id),
		/** The writes there were by now. */
		count: () => writes,
		/** Whether the server has a row there that was written before that many writes: nobody who wrote since put it there. */
		hadBefore(id: string, count: number): boolean {
			return this.isThere(id) && (server.get(id)?.n ?? 0) <= count;
		},
		/** Whether a row with this content was made from `had`: who has it has all that `had` says. */
		isFrom: (id: string, row: Payload, had: Payload): boolean =>
			made.get(`${id}:${contentOf(row)}`)?.has(contentOf(had)) ?? false,
		/** Whether `now` was made by somebody who had `had`. */
		knew: (id: string, had: Payload, now: Payload): boolean =>
			contentOf(had) === contentOf(now) ||
			(versions.get(key(id, now))?.has(contentOf(had)) ?? false),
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
	v?: number;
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
const choicesOf = async (phone: Phone) =>
	(await phone.actions.entries("aside:")).map(
		([, text]) => JSON.parse(text) as Aside,
	);
const asidesOf = async (phone: Phone) =>
	(await choicesOf(phone)).flatMap(({ rows }) => rows);

type Rows = readonly Aside["rows"][number][];

/**
 * Whether each leg is where its entry is, once: a balance says nothing of that, as
 * it agrees with a leg that nobody can explain, and with two. `isLost`: nobody can
 * read the entry, or it was given up.
 */
export function legsAstray(
	rows: readonly { table: unknown; row: object }[],
	isLost: (table: string, id: string) => boolean,
): string | null {
	const there = new Set(rows.map((x) => `${x.table}:${(x.row as Row).id}`));
	const seen = new Set<string>();
	for (const { table, row } of rows) {
		if (table !== "AccountLeg") continue;
		const { id, expenseId, transferId, accountId, amount } = row as Row;
		if (!expenseId && !transferId) continue;
		const [of, entry] = expenseId
			? ["Expense", String(expenseId)]
			: ["Transfer", String(transferId)];
		const leg = `the leg ${String(id).slice(0, 4)} of ${amount}`;
		if (!there.has(`${of}:${entry}`) && !isLost(of, entry))
			return `${leg} has no ${of} ${entry.slice(0, 4)}`;
		const place = expenseId ? entry : `${entry} ${accountId}`;
		if (seen.has(place))
			return `${leg} is one more of the ${of} ${entry.slice(0, 4)}`;
		seen.add(place);
	}
	return null;
}
/** The same of all that a phone holds. */
export async function legsAstrayOn(
	phone: Phone,
	{ keys }: World,
): Promise<string | null> {
	const held = await heldBy(phone);
	const isLost = (table: string, id: string) => {
		const { bad, p: payload } = held?.get(recordId(p, keys, table, id)) ?? {};
		return !!bad || payload?.givenUp === true;
	};
	return legsAstray(Object.values(await phone.rows()), isLost);
}

/**
 * What becomes of the lost deletion of a leg that is there again. It `waits` while
 * the phone has its entry as deleted, also over a record nobody can read: it is
 * owed until the leg goes (`legsAstray`), or the entry is there after all. It is
 * `asked` about with the lost deletion of its entry: a leg goes and stays with that,
 * and never alone.
 */
export function legDeletion(
	held: ReadonlyMap<string, { p: Payload | null }>,
	listed: Rows,
	keys: World["keys"],
	leg: Record<string, unknown> | null,
): "waits" | "asked" | null {
	for (const [table, id] of [
		["Expense", leg?.expenseId],
		["Transfer", leg?.transferId],
	] as const) {
		if (typeof id !== "string") continue;
		const { p: entry } = held.get(recordId(p, keys, table, id)) ?? {};
		if (entry?.deleted && !entry.givenUp) return "waits";
		const isEntry = (row: Rows[number]) =>
			row.table === table && row.rowId === id && row.change === "removed";
		if (listed.some(isEntry)) return "asked";
	}
	return null;
}
interface Lost {
	id: string;
	had: Payload;
	/** The Keep that was taken back had only brought it along, under this row id. */
	brought?: string;
	/** The deletion of a leg that waits for the one of its entry: only the cache knows of it. */
	waits?: true;
}
/** What each phone once held, and what of it is still owed to the person. */
export function createWatch(w: World, lineage: Lineage) {
	const seen = new Map<Phone, Map<string, Payload>>();
	const owing = new Map<Phone, Map<string, Lost>>();
	/**
	 * Discarded on a phone that still has them confirmed: a sync that was cut off
	 * had set them aside and taken nothing in. They go with its next whole one,
	 * and the person said so already.
	 */
	const going = new Map<Phone, Set<string>>();
	/**
	 * Recorded balances that were kept. A Keep leaves the day a newer one it has
	 * by then (keep.ts), also when the phone still had the row as it was kept.
	 */
	const keptDays = new Set<string>();
	const isNewerDay = (had: Row, row: Row | null) =>
		!!row &&
		row.accountId === had.accountId &&
		row.date === had.date &&
		String(row.recordedAt) >= String(had.recordedAt);
	/**
	 * A leg of an entry that has another one by now, which moves the same money in
	 * the same account: an expense that was deleted and taken back has a new leg, and
	 * a Keep never puts the old one beside it (keep-money.ts, `isMovedAlready`).
	 */
	const hasOtherLeg = (had: Row, now: ReadonlyMap<string, Payload>) =>
		[...now.values()].some(({ table, row }) => {
			const leg = table === "AccountLeg" ? (row as Row | undefined) : undefined;
			const whole = had.expenseId ?? had.transferId;
			return (
				!!leg &&
				!!whole &&
				leg.id !== had.id &&
				(leg.expenseId ?? leg.transferId) === whole &&
				leg.accountId === had.accountId &&
				Number(leg.amount) === Number(had.amount)
			);
		});
	const gaveWay = (lost: Lost, now: ReadonlyMap<string, Payload>) => {
		const had = rowOf(lost.had);
		if (had && lost.had.table === "AccountLeg" && hasOtherLeg(had, now))
			return true;
		if (!had || !keptDays.has(nameOf(lost))) return false;
		return [...now.values()].some(
			(x) => x.table === "AssetSnapshot" && isNewerDay(had, rowOf(x)),
		);
	};
	/** Rows the person said stay, though a deletion of them was lost, by the phone they said it on. */
	const staying = new Map<Phone, Set<unknown>>();
	/** Rows somebody deleted, or deleted again, since the last such word. */
	const goingSince = new Set<unknown>();
	/** Rows that were kept, and the ones of them that somebody deleted after that: both may go in one upload, which then says nothing of the row. */
	const keptRows = new Set<unknown>();
	const goneAgain = new Set<unknown>();
	const isGoneAgain = (row: Row | null) =>
		!!row &&
		[row.id, row.expenseId, row.transferId, row.accountId].some((id) =>
			goneAgain.has(id),
		);
	/** Whatever somebody knew of it: a deletion from before that word does not take it. */
	const isTaken = (
		phone: Phone,
		{ had }: Lost,
		now: Payload | null | undefined,
	) => {
		const row = rowOf(had);
		if (!row || !now?.deleted || !staying.get(phone)?.has(row.id)) return false;
		const { id, expenseId, transferId, accountId } = row;
		return ![id, expenseId, transferId, accountId].some((x) =>
			goingSince.has(x),
		);
	};
	/** The person said that this row stays, or what it is part of. */
	const isStaying = (phone: Phone, row: Row | null) =>
		!!row &&
		[row.id, row.expenseId, row.transferId].some(
			(id) => !!staying.get(phone)?.has(id) && !goingSince.has(id),
		);
	const isCovered = (
		phone: Phone,
		lost: Lost,
		now: Payload | null | undefined,
	) => lineage.covers(lost.id, lost.had, now) && !isTaken(phone, lost, now);
	/** Contents the person let go of, or wants back, whoever asked them. */
	const decided = new Set<string>();
	/** What was let go of, with the phone that was done on: the word counts on every other one too, also for what the row was made from. */
	const letGo: { by: Phone; name: string; row: Rows[number] }[] = [];
	const isLetGo = (phone: Phone, name: string, { id, had }: Lost) =>
		letGo.some(({ by, name: other, row }) => {
			if (by === phone || row.record !== id) return false;
			const mine = row.mine && ({ table: row.table, row: row.mine } as Payload);
			return name === other || (!!mine && lineage.isFrom(id, mine, had));
		});
	/**
	 * Rows, by id, that the person wanted back after they were deleted: kept on a
	 * phone that never heard of the deletion, or by an undo of it. With those that
	 * are part of them.
	 */
	const wanted = new Set<unknown>();
	const isWanted = (row: Row | null) =>
		!!row &&
		[row.id, row.expenseId, row.transferId].some((id) => wanted.has(id));
	const nameOf = ({ id, had }: Lost) => `${id}:${contentOf(had)}`;
	const owedBy = (phone: Phone) => {
		const known = owing.get(phone) ?? new Map<string, Lost>();
		owing.set(phone, known);
		return known;
	};
	/**
	 * Whether a listed row says what `had` did: it is that, or what this phone
	 * made of it in an upload it never pulled.
	 */
	const saysAll = (
		{ record, table, mine }: Rows[number],
		{ id, had }: Lost,
	): boolean => {
		if (record !== id) return false;
		const row = mine && ({ table, row: mine } as Payload);
		if (contentOf(row) === contentOf(had)) return true;
		return !!row && !!rowOf(had) && lineage.isFrom(id, row, had);
	};
	const isListed = (rows: Rows, lost: Lost) =>
		rows.some((row) => saysAll(row, lost));
	/** A row that was only brought along is no loss while a choice has its copy: the next Keep brings it again. It is listed only when the undo took it out. */
	const isCarried = (choices: readonly Aside[], { had, brought }: Lost) =>
		choices.some(({ parents }) =>
			parents.some(
				({ table, id, row }) =>
					table === had.table &&
					id === brought &&
					contentOf({ table, row } as Payload) === contentOf(had),
			),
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
		/**
		 * After every sync. `isDeciding`: the person just chose the server's rows.
		 * `counted`: the record whose loss was found by who saw what (storm-seen.ts)
		 * in this very look, and counted as a known limit. It is no second loss here,
		 * where the times decide: they say so of a deletion that came later, and not
		 * of one with the same time, which clocks that went back leave.
		 */
		async look(phone: Phone, isDeciding = false): Promise<string | null> {
			const held = await heldBy(phone);
			if (!held) return null;
			const owed = owedBy(phone);
			const now = new Map<string, Payload>();
			for (const [id, { p: payload }] of held)
				if (payload && !payload.givenUp && id !== headId(p, w.keys))
					if (!MADE_AGAIN.includes(payload.table)) now.set(id, payload);
			for (const [id, had] of seen.get(phone) ?? []) {
				const has = now.get(id);
				const row = rowOf(has);
				// A leg goes back with its entry, over its own deletion too, and the
				// phone asks about the account.
				const account = recordId(
					p,
					w.keys,
					"AssetAccount",
					String(row?.accountId),
				);
				const isAsked =
					has?.table === "AccountLeg" && now.get(account)?.check === true;
				const isBackAsAsked =
					!rowOf(had) && (isWanted(row) || isStaying(phone, row) || isAsked);
				if (isBackAsAsked || isCovered(phone, { id, had }, has)) continue;
				const name = nameOf({ id, had });
				if (gaveWay({ id, had }, now)) continue;
				if (!going.get(phone)?.delete(name)) owed.set(name, { id, had });
			}
			seen.set(phone, now);
			const choices = await choicesOf(phone);
			const listed = choices.flatMap(({ rows }) => rows);
			for (const [name, lost] of owed) {
				const is = now.get(lost.id);
				const isAsAsked = !rowOf(is) && isGoneAgain(rowOf(lost.had));
				const isSaid = isAsAsked || isLetGo(phone, name, lost);
				const isLegGone = lost.had.table === "AccountLeg" && !rowOf(lost.had);
				if (isSaid || isCovered(phone, lost, is)) owed.delete(name);
				else if (isLegGone && isStaying(phone, rowOf(is))) owed.delete(name);
				else if (isLegGone && legDeletion(held, listed, w.keys, rowOf(is))) {
					lost.waits = true;
				} else if (isListed(listed, lost) || isCarried(choices, lost)) continue;
				else if (isDeciding) {
					decided.add(name);
					owed.delete(name);
				} else return `lost without a word: ${say(lost, now.get(lost.id))}`;
			}
			return null;
		},
		/** After a whole sync: what it still has, the server has too, whatever was discarded before. */
		tookIn: (phone: Phone) => void going.delete(phone),
		/** The person took the deletion of this row back. */
		wantsBack(rowId: string): void {
			wanted.add(rowId);
			goneAgain.delete(rowId);
		},
		/** Somebody deletes this row now, or keeps a deletion of it. */
		goes: (rowId: string) => void goingSince.add(rowId),
		/** And was told that it is gone. */
		went(rowId: string): void {
			wanted.delete(rowId);
			if (keptRows.has(rowId)) goneAgain.add(rowId);
		},
		/**
		 * Of a row this phone just listed as lost: whether somebody who had it
		 * deleted it since, which is no loss. Not of a change of one: a delete that
		 * waited here goes out in the same sync, after the change was listed.
		 */
		async isNeedless(
			phone: Phone,
			{ record, table, mine, change }: Rows[number],
		) {
			const now = (await heldBy(phone))?.get(record);
			if (change !== "added" || !mine) return false;
			if (!now?.p?.deleted || now.p.givenUp || now.bad) return false;
			const { at } = (now.p.mended ?? {}) as { at?: number };
			// An older copy went back, and was deleted by somebody who may never have
			// known the balance that this phone had. No line above tells two balances
			// apart, as nobody types them.
			if (table === "AssetAccount" && lineage.hadGap(record)) return false;
			const had = { table, row: mine } as Payload;
			return at !== now.v && lineage.knew(record, had, now.p);
		},
		/** The person lets go of a lost deletion. Not when another one is on its way already, or stored by now. */
		stays(phone: Phone, rowId: string, record: string): void {
			if (!lineage.isThere(record)) return;
			goingSince.delete(rowId);
			staying.set(phone, (staying.get(phone) ?? new Set()).add(rowId));
		},
		/** The person kept or dropped these rows. */
		decide(phone: Phone, rows: Rows, isKept: boolean): void {
			for (const { table, rowId, change, mine } of rows) {
				if (!isKept || change !== "added") continue;
				for (const known of [wanted, keptRows]) known.add(rowId);
				goneAgain.delete(rowId);
				// It brings what it names, though that was deleted.
				for (const column of Object.keys(recordSpec(table).refs))
					if (mine?.[column]) wanted.add(mine[column]);
			}
			const owed = owedBy(phone);
			for (const [name, { id }] of owed)
				if (rows.some((r) => r.record === id)) owed.delete(name);
			const goes = going.get(phone) ?? new Set();
			going.set(phone, goes);
			for (const row of rows) {
				const { record: id, table, mine } = row;
				const listed = `${id}:${contentOf(mine && ({ table, row: mine } as Payload))}`;
				decided.add(listed);
				if (isKept) goes.delete(listed);
				if (isKept && table === "AssetSnapshot") keptDays.add(listed);
				if (!isKept) {
					const gone = { table, deleted: true };
					const name = mine ? listed : nameOf({ id, had: gone });
					letGo.push({ by: phone, name, row });
				}
				const had = seen.get(phone)?.get(id);
				if (!had || !saysAll(row, { id, had })) continue;
				const name = nameOf({ id, had });
				decided.add(name);
				if (isKept) goes.delete(name);
				else goes.add(name);
			}
		},
		/** They were kept, and that was taken back: they are listed as before. */
		owesAgain(phone: Phone, rows: Rows): void {
			for (const { record: id, table, rowId, mine, brought } of rows) {
				const had = (
					mine ? { table, row: mine } : { table, id: rowId, deleted: true }
				) as Payload;
				wanted.delete(rowId);
				const along = brought && { brought: rowId };
				owedBy(phone).set(nameOf({ id, had }), { id, had, ...along });
				decided.delete(nameOf({ id, had }));
				keptDays.delete(nameOf({ id, had }));
				going.get(phone)?.delete(nameOf({ id, had }));
			}
		},
		/** Its cache is gone, and what was only in there cannot come back. */
		forget(phone: Phone): void {
			seen.delete(phone);
			going.delete(phone);
			// It goes with the deletion of its entry, over a record that is listed.
			const owed = owedBy(phone);
			for (const [name, { waits }] of owed) if (waits) owed.delete(name);
		},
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
	/** Cash and the bank held this. Of one opened in the round it is what the first phone saw. */
	const start = (account: string, seen: string) =>
		new Set([
			[w.id.cash, w.id.bank].includes(account)
				? START_BALANCE.toFixed(2)
				: seen,
		]);
	/** The accounts whose balance was typed on a phone, once each, until it has sent that. */
	const typed = new Map<Phone, string[]>();
	/** What became right only because somebody typed it. */
	const byTyping = new Map<string, string[]>();
	const accept = (account: string, base: string | undefined) => {
		if (base === undefined) return;
		known.set(account, (known.get(account) ?? start(account, base)).add(base));
	};
	const isAsked = (held: ReadonlyMap<string, Stored>, account: string) =>
		held.get(recordId(p, w.keys, "AssetAccount", account))?.p?.check === true;

	let short = false;
	/** Whether some of these amounts are all that a base is off by. */
	const isBy = (
		amounts: readonly number[],
		bases: ReadonlySet<string>,
		base: string,
	) => {
		let sums = [0];
		for (const by of amounts) sums = [...sums, ...sums.map((sum) => sum + by)];
		return [...bases].some((known) =>
			sums.some((sum) => (Number(known) + sum).toFixed(2) === base),
		);
	};
	const isUnread = (held: ReadonlyMap<string, Stored>, account: string) =>
		!!held.get(recordId(p, w.keys, "AssetAccount", account))?.bad;

	return {
		/** Whether an account came back with the money of a leg nobody could read, since this was asked last. */
		isShort: () => {
			const was = short;
			short = false;
			return was;
		},
		/** The person is about to say on this phone that the balance is right as it is there. Answers what takes the word, once the phone did. */
		async wordOn(phone: Phone, account: string): Promise<() => void> {
			const held = await heldBy(phone);
			const base = held ? basesIn(held).get(account) : undefined;
			return () => accept(account, base);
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
		async look(
			phone: Phone,
			/** The amounts of legs that a restore may have taken unread, by account. */
			unread: ReadonlyMap<string, readonly number[]> = new Map(),
		): Promise<string | null> {
			const held = await heldBy(phone);
			if (!held) return null;
			const isWaitingFor = (id: string, { p: payload, bad }: Stored) =>
				id !== headId(p, w.keys) &&
				(payload
					? payload.givenUp === true ||
						(!!bad && payload.table === "AccountLeg")
					: !!bad);
			for (const [id, r] of held) if (isWaitingFor(id, r)) return null;
			// Under a head it cannot read it may hold half of an upload, and says so.
			// (An app that just died says nothing.)
			if (await phone.store.isUnsure().catch(() => true)) return null;
			const isWaiting = (await phone.actions.entries("action:")).some(
				([, text]) => {
					const { action, sentAt } = JSON.parse(text);
					return action && !sentAt;
				},
			);
			for (const [account, base] of basesIn(held)) {
				if (isAsked(held, account) || isUnread(held, account)) continue;
				const bases = known.get(account) ?? start(account, base);
				known.set(account, bases);
				if (bases.has(base)) continue;
				if (isBy(unread.get(account) ?? [], bases, base)) {
					short = true;
					continue;
				}
				// Typed on either phone: that one may still wait for a record to be read.
				if ([...typed.values()].some((all) => all.includes(account))) {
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

// ── Units the budget counts ───────────────────────────────────────────────

type Entry = { table: unknown; row: object };
/**
 * Each account, by what it holds and every entry in it, with what it counts,
 * and whether its entries explain that: nobody types units in a round, so
 * otherwise a low balance took some.
 */
function countedIn(
	rows: readonly Entry[],
): Map<string, [holds: string, counted: number, isPlain: boolean]> {
	const of = (table: string) =>
		rows.flatMap((x) => (x.table === table ? [x.row as Row] : []));
	const [legs, transfers] = [of("AccountLeg"), of("Transfer")];
	return new Map(
		of("AssetAccount").map(({ id, balance, countedUnits }) => {
			const entries = [
				...legs.flatMap((x) => (x.accountId === id ? [`leg ${x.id}`] : [])),
				...transfers.flatMap((x) => [
					...(x.fromAccountId === id ? [`from ${x.id}`] : []),
					...(x.toAccountId === id ? [`to ${x.id}`] : []),
				]),
			].sort();
			const holds = [Number(balance), ...entries].join();
			let units = 0;
			for (const x of legs)
				if (x.accountId === id) units += Number(x.countedUnits);
			for (const x of transfers) {
				if (x.fromAccountId === id) units -= Number(x.countedFromUnits);
				if (x.toAccountId === id) units += Number(x.countedToUnits);
			}
			const most = Math.max(0, Math.min(units, Number(balance)));
			const counted = Number(countedUnits);
			return [String(id), [holds, counted, counted === most]];
		}),
	);
}

/**
 * An account that a Keep gives back all it had when the server lost some of it
 * counts what it counted then, whatever was kept first.
 */
export function createUnits() {
	const had = new Map<Phone, Map<string, Map<string, Set<number>>>>();
	return {
		/** What the phone has confirmed is about to be lost. */
		async beforeLoss(phone: Phone): Promise<void> {
			const held = await heldBy(phone);
			const rows = [...(held?.values() ?? [])].flatMap(({ p: payload }) =>
				payload?.row
					? [{ table: payload.table, row: payload.row as object }]
					: [],
			);
			const mine = had.get(phone) ?? new Map();
			had.set(phone, mine);
			for (const [id, [holds, counted]] of countedIn(rows)) {
				const known = mine.get(id) ?? new Map<string, Set<number>>();
				mine.set(id, known);
				known.set(holds, (known.get(holds) ?? new Set()).add(counted));
			}
		},
		/** What the phone showed before a Keep, and shows once that is taken back. */
		undone(before: readonly Entry[], after: readonly Entry[]): string | null {
			const was = countedIn(before);
			for (const [id, [holds, counted]] of countedIn(after)) {
				const [held, did] = was.get(id) ?? [];
				if (held === holds && did !== counted)
					return `the account ${id.slice(0, 4)} is as before, and counts ${counted} instead of ${did}`;
			}
			return null;
		},
		/** What the phone shows before and after a Keep. */
		kept(
			phone: Phone,
			before: readonly Entry[],
			after: readonly Entry[],
		): string | null {
			const was = countedIn(before);
			for (const [id, [holds, counted, isAsSaid]] of countedIn(after)) {
				const known = had.get(phone)?.get(id)?.get(holds);
				const [held, , isPlain = true] = was.get(id) ?? [];
				// What a low balance took since the loss does not come back.
				if (!known || held === holds || !isPlain || known.has(counted))
					continue;
				// It was in another state at another loss. What a low balance had taken is
				// known to the choices of one of them only, so when one of the other is
				// kept last it counts what its entries say.
				const states = had.get(phone)?.get(id)?.size ?? 0;
				if (isAsSaid && states > 1) continue;
				return `the account ${id.slice(0, 4)} is as it was, and counts ${counted} instead of ${[...known]}`;
			}
			return null;
		},
	};
}
