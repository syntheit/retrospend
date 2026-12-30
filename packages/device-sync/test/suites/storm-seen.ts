/**
 * Who saw what: the truth the listing is held to (storm.ts). It is worked out
 * from the uploads and the content of the records alone. Neither the names of
 * sealings nor what a record says of itself is read here, so it runs on code
 * that has no such thing.
 *
 * Every content a record ever had is a node. A write is made from what the vault
 * had under it, also when the disk damaged that since: whoever wrote over damage
 * it had not noticed had read what was there. A copy that goes back is the node
 * it was; what a person kept or let go of is added when the row is written next.
 * A phone that goes from one content to another which is not made from the first
 * has lost something, and says so once; and it says so only then.
 */
import { canonicalJson } from "@retrospend/crypto";
import { lostOf } from "../../src/aside";
import { follows, LEG_MOVES } from "../../src/derived";
import { type Held, openHeld } from "../../src/held";
import { onlyRead } from "../../src/lease";
import { MADE_AGAIN } from "../../src/namers";
import {
	headId,
	openWire,
	type Payload,
	type WireRecordDto,
} from "../../src/records";
import type { SetAsideRow } from "../../src/types";
import { type Phone, p, type World } from "../world";
import { legDeletion } from "./storm-model";

const same = (a: unknown, b: unknown) =>
	canonicalJson((a ?? null) as never) === canonicalJson((b ?? null) as never);
const printOf = ({ row, deleted, givenUp, times }: Payload) =>
	canonicalJson({
		row: row ?? null,
		gone: deleted ?? null,
		up: givenUp ?? null,
		times: times ?? null,
	});
type Write = { id: string; baseVersion: number; ciphertext: string | null };

/** What a phone did that nobody could follow from what was written. */
export interface Strange {
	/** It went on to a content made by somebody who never saw what it had, and said nothing. */
	lost?: { record: string; what: string };
	/** It asks about rows that whoever wrote what is there now had seen, all of them. */
	needless?: string;
	/** Why that one is known to be asked (docs/security/threat-model.md, section 6). */
	excuse?: string;
}

export function createSeen(keys: () => World["keys"]) {
	/** What the vault has of each record; null when nobody can read it. */
	let vault = new Map<string, { print: string } | null>();
	const written = new Set<string>();
	/** Records of which a content was written once more, over what a restore had left. */
	const sentAgain = new Set<string>();
	/** What a content is made from by a Keep alone, and the records whose Keep was taken back. */
	const byKeep = new Map<string, Set<string>>();
	const takenBack = new Set<string>();
	/** Records a restored vault did not have: the deletion of one is of nothing then, and whoever takes it back writes a new row. */
	const absent = new Set<string>();
	/** Known to whoever wrote a content, but not what it is made from. */
	const overOf = new Map<string, Set<string>>();
	const madeFrom = new Map<string, Set<string>>();
	const contents = new Map<string, Map<string, Payload>>();
	/** What the person decided on, by record. */
	const decided = new Map<string, { row: SetAsideRow; isKept: boolean }[]>();
	const phones = new Map<Phone, Map<string, Payload>>();
	/** Every content a version ever had: after a restore a number is used again. */
	const versions = new Map<string, Set<string>>();
	const listed = new Map<Phone, Set<string>>();
	const known = new Map<Phone, Set<string>>();

	const learn = (id: string, payload: Payload): string => {
		const print = printOf(payload);
		const all = contents.get(id) ?? new Map();
		contents.set(id, all.set(print, all.get(print) ?? payload));
		return print;
	};
	const add = (id: string, to: string, from: string) => {
		if (to === from) return;
		const key = `${id} ${to}`;
		madeFrom.set(key, (madeFrom.get(key) ?? new Set()).add(from));
	};
	/** The contents this phone's row was, by what a choice says of it. */
	function nodesOf(lost: SetAsideRow): string[] {
		const { record, mine, change, madeAt, table } = lost;
		const all = [...(contents.get(record) ?? [])].filter(
			([, { row, deleted }]) =>
				change === "removed" ? deleted === true : row && same(row, mine),
		);
		// The same row may have been deleted and taken back since: by when it was made.
		const exact = all.filter(([, { times }]) =>
			madeAt.includes(String((times as Payload | undefined)?.row)),
		);
		// Of an account it says when that was opened, and of a balance when it was typed.
		const isExact = exact.length > 0 && !Object.hasOwn(LEG_MOVES, table);
		return (isExact ? exact : all).map(([print]) => print);
	}
	function has(id: string, now: string, was: string): boolean {
		const seen = new Set([now]);
		for (const at of seen) {
			if (at === was || overOf.get(`${id} ${at}`)?.has(was)) return true;
			for (const x of madeFrom.get(`${id} ${at}`) ?? []) seen.add(x);
		}
		return false;
	}
	const open = (wire: WireRecordDto) => {
		const opened = openWire(p, keys(), wire);
		return "payload" in opened ? opened.payload : null;
	};

	return {
		/** Whether `now` is made from `had`. */
		knew(id: string, had: Payload, now: Payload | null | undefined): boolean {
			return !!now && has(id, printOf(now), printOf(had));
		},
		wrote(writes: readonly Write[]) {
			for (const { id, baseVersion, ciphertext } of writes) {
				if (id === headId(p, keys())) continue;
				const wire = { id, version: baseVersion + 1, ciphertext };
				const payload = open(wire as WireRecordDto);
				if (!payload) continue;
				const name = `${id} ${printOf(payload)}`;
				const isKnown = written.has(name);
				const isOver = vault.get(id)?.print !== printOf(payload);
				// Not by a Keep, which says what it was made from.
				const isKept = (decided.get(id) ?? []).some((x) => x.isKept);
				if (isKnown && isOver && !isKept && !payload.mended) sentAgain.add(id);
				written.add(name);
				const now = learn(id, payload);
				const below = vault.get(id);
				// A copy that goes back, but not as it was: a leg goes with its entry.
				const { from, at } = (payload.mended ?? {}) as Record<string, number>;
				const isBack = at === wire.version;
				// The same words again, by an action that a restore had taken: by now its
				// phone had seen what it goes over.
				if (below && isKnown && !isBack) add(id, now, below.print);
				if (below && !isKnown && !isBack) {
					// The undo of a Keep goes on from what was there before it.
					const by = byKeep.get(`${id} ${below.print}`);
					const from = [...(madeFrom.get(`${id} ${below.print}`) ?? [])];
					if (by && takenBack.has(id)) {
						for (const was of from) if (!by.has(was)) add(id, now, was);
						// It saw the kept row itself, and not what that had taken in.
						const key = `${id} ${now}`;
						overOf.set(key, (overOf.get(key) ?? new Set()).add(below.print));
						takenBack.delete(id);
					} else add(id, now, below.print);
				}
				if (isBack && !isKnown)
					for (const was of versions.get(`${id} ${from}`) ?? [])
						add(id, now, was);
				// Of no known age: by the times it took along.
				for (const [was, x] of isBack && !isKnown
					? (contents.get(id) ?? [])
					: [])
					if (was !== now && x.times && same(x.times, payload.times))
						add(id, now, was);
				const key = `${id} ${wire.version}`;
				versions.set(key, (versions.get(key) ?? new Set()).add(now));
				// Whoever gives a record up says nothing of what it was.
				if (payload.givenUp) {
					vault.set(id, { print: now });
					continue;
				}
				for (const { row, isKept } of decided.get(id) ?? []) {
					const { columns, mine, change } = row;
					const mineRow = payload.row as Payload | undefined;
					const isIn =
						change === "removed"
							? !mineRow
							: mineRow &&
								(columns ?? Object.keys(mine ?? {})).every(
									(c) => columns === undefined || same(mineRow[c], mine?.[c]),
								);
					if (!isKept || isIn)
						for (const was of nodesOf(row)) {
							add(id, now, was);
							const by = `${id} ${now}`;
							byKeep.set(by, (byKeep.get(by) ?? new Set()).add(was));
						}
				}
				vault.set(id, { print: now });
			}
		},
		restored(wires: readonly WireRecordDto[]) {
			vault = new Map();
			for (const id of contents.keys())
				if (!wires.some((wire) => wire.id === id)) absent.add(id);
			for (const wire of wires) {
				if (wire.id === headId(p, keys())) continue;
				const payload = open(wire);
				vault.set(wire.id, payload && { print: learn(wire.id, payload) });
			}
		},
		decide(rows: readonly SetAsideRow[], isKept: boolean) {
			for (const row of rows)
				decided.set(row.record, [
					...(decided.get(row.record) ?? []),
					{ row, isKept },
				]);
		},
		undoes(rows: readonly SetAsideRow[]) {
			for (const row of rows) {
				const all = decided.get(row.record) ?? [];
				decided.set(
					row.record,
					all.filter((x) => !same(x.row.mine, row.mine)),
				);
				takenBack.add(row.record);
			}
		},
		forget(phone: Phone) {
			phones.delete(phone);
		},
		/** After anything that may have moved what a phone holds: what it lost without a word, and what it lists for nothing. */
		async look(phone: Phone, isDeciding = false): Promise<Strange> {
			const strange: Strange = {};
			const held = await openHeld(onlyRead(phone.cache()));
			const mine = listed.get(phone) ?? new Set<string>();
			listed.set(phone, mine);
			const all = known.get(phone) ?? new Set<string>();
			known.set(phone, all);
			const before = phones.get(phone);
			const nowOf = (record: string): Held | undefined =>
				held.records.get(record);
			for (const [key, text] of await phone.actions.entries("aside:")) {
				const { rows, undone } = JSON.parse(text) as {
					rows: SetAsideRow[];
					undone?: true;
				};
				for (const { record } of rows) mine.add(record);
				if (all.has(key)) continue;
				// Set aside, and the app died before it took the server's rows in.
				const isHalfway = rows.some((row) => {
					const now = nowOf(row.record);
					const held =
						!!now?.p && nodesOf(row).includes(learn(row.record, now.p));
					return held && !now?.bad;
				});
				if (isHalfway) continue;
				all.add(key);
				if (undone || !before) continue;
				const isLost = rows.some((row) => {
					const now = nowOf(row.record);
					if (!now?.p || now.bad) return true;
					const to = learn(row.record, now.p);
					const from = nodesOf(row);
					return (
						from.length === 0 || from.some((was) => !has(row.record, to, was))
					);
				});
				if (isLost || strange.needless) continue;
				strange.needless = rows
					.map((x) => `${x.change} ${x.table} ${x.record.slice(0, 4)}`)
					.join(", ");
				const isWord = rows.some(({ record }) =>
					(decided.get(record) ?? []).some(({ isKept }) => !isKept),
				);
				// Put back after a restore, it may be older than somebody's word that the
				// row stays, so everybody who has the row is asked.
				const isOldDeletion = rows.some(({ record }) => {
					const { p: now, v } = nowOf(record) ?? {};
					const { from, at } = (now?.mended ?? {}) as Record<string, number>;
					return now?.deleted === true && from === 0 && at === v;
				});
				// The choice names what was lost then. The row itself went with another
				// restore, before the Keep was sent and wrote it anew.
				const isAfterKeep = rows.some(({ record }) => {
					const now = nowOf(record)?.p;
					return (
						absent.has(record) &&
						!!now &&
						byKeep.has(`${record} ${printOf(now)}`)
					);
				});
				if (isAfterKeep)
					strange.excuse = "a Keep that was sent after another restore";
				else if (isOldDeletion)
					strange.excuse = "a deletion of no known age went back";
				else if (isWord)
					strange.excuse = "a word that met a newer version before it was sent";
				else if (rows.some(({ record }) => sentAgain.has(record)))
					strange.excuse = "a write that ran again after a restore";
			}
			if (!held.feed().complete) return strange;
			const next = new Map<string, Payload>();
			const head = headId(p, keys());
			const asked = (await phone.actions.entries("aside:")).flatMap(
				([, text]) => (JSON.parse(text) as { rows: SetAsideRow[] }).rows,
			);
			for (const id of new Set([
				...(before?.keys() ?? []),
				...held.records.keys(),
			])) {
				if (id === head) continue;
				const was = before?.get(id);
				const now = nowOf(id);
				// It still goes by its own copy. That is a deletion by now when it was
				// made from the row, and what is stored of it can't be read. So is a leg
				// nobody could read, whose entry is deleted.
				if (was && now && (now.bad || now.fix === "put_back")) {
					const gone = now.p?.deleted && !now.p.givenUp ? now.p : null;
					const isOver =
						gone &&
						(was.table === "AccountLeg" ||
							has(id, learn(id, gone), learn(id, was)));
					next.set(id, isOver ? gone : was);
					continue;
				}
				if (now?.p) next.set(id, now.p);
				if (!was || !before) continue;
				const [from, to] = [learn(id, was), now?.p ? learn(id, now.p) : null];
				if (from === to) continue;
				// The person just chose the server's rows.
				if (isDeciding || (to !== null && has(id, to, from))) continue;
				const lost = lostOf(id, was, now?.p ?? null, true, now?.v);
				if (lost?.change === "removed" && absent.has(id)) continue;
				// A leg goes back with its entry, over its deletion too, and its account asks.
				const { at } = (now?.p?.mended ?? {}) as { at?: number };
				const isLeg = lost?.table === "AccountLeg" && lost.change === "removed";
				if (isLeg && at === now?.v) continue;
				const row = now?.p?.row as Record<string, unknown> | undefined;
				const whither =
					isLeg && legDeletion(held.records, asked, keys(), row ?? null);
				if (whither === "waits") next.set(id, was);
				if (whither) continue;
				// Whoever wrote it had one that lacks only what follows from other rows.
				const isAsGood = [...(contents.get(id) ?? [])].some(
					([node, x]) =>
						to !== null &&
						has(id, to, node) &&
						node !== to &&
						!lostOf(id, was, x, true),
				);
				if (isAsGood) continue;
				if (!lost || MADE_AGAIN.includes(lost.table) || mine.has(id)) continue;
				// Kept on another phone and taken back there: it is listed there.
				let isElsewhere = false;
				// Also in parts, by as many choices as Keeps were taken back there.
				const saidThere: SetAsideRow[] = [];
				for (const other of listed.keys())
					for (const [, text] of await other.actions.entries("aside:")) {
						const { rows, undone } = JSON.parse(text) as {
							rows: SetAsideRow[];
							undone?: true;
						};
						for (const row of rows.filter(({ record }) => record === id)) {
							isElsewhere ||= nodesOf(row).some((n) => has(id, n, from));
							if (undone && other !== phone) saidThere.push(row);
						}
					}
				const had = was.row as Record<string, unknown> | undefined;
				const columns = lost.columns ?? Object.keys(had ?? {});
				const isSaid = (c: string) =>
					follows(lost.table, c) ||
					saidThere.some(({ mine }) => !!mine && same(mine[c], had?.[c]));
				isElsewhere ||= !!had && columns.every(isSaid);
				// Or let go of there.
				const isDropped = (decided.get(id) ?? []).some(
					({ row, isKept }) =>
						!isKept && nodesOf(row).some((n) => has(id, n, from)),
				);
				if (isElsewhere || isDropped) continue;
				const what = `${lost.change} ${lost.table} ${id.slice(0, 4)} ${lost.columns ?? ""}`;
				strange.lost ??= { record: id, what };
			}
			phones.set(phone, next);
			return strange;
		},
	};
}
