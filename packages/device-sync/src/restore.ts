// When the server went back: it was restored, or another phone went on from
// where a restored server left it. Its rows are the confirmed ones from then
// on. What this phone has and they lack is put aside first (aside.ts), in the
// durable store, so a crash in between finds the same again.
import { type Aside, choicesOf, lostOf, parentsOf } from "./aside";
import type { Core } from "./core";
import { type Held, isApart, type Merged } from "./held";
import type { Payload } from "./records";
import type { FullRow, SetAsideRow } from "./types";

type Row = FullRow["row"];

export function createRestore(core: Core) {
	const { host, log, held, idOf, idOfHead } = core;

	/** What this phone has: the content it accepted, whatever the server says now. */
	const mineOf = (table: string, id: string) =>
		held.records.get(idOf(table, id))?.p?.row as Row | undefined;
	function legsByAccount(): Map<string, Row[]> {
		const legs = new Map<string, Row[]>();
		for (const { p } of held.records.values()) {
			if (p?.table !== "AccountLeg" || !p.row) continue;
			const row = p.row as Row;
			const account = String(row.accountId);
			legs.set(account, [...(legs.get(account) ?? []), row]);
		}
		return legs;
	}

	async function putAside(lost: readonly SetAsideRow[]): Promise<void> {
		// Of a first pull that was cut off nothing was ever shown.
		if (lost.length === 0 || !held.feed().complete) return;
		const legs = legsByAccount();
		// The same loss found again after a crash has the same name.
		const before = held.records.get(idOfHead())?.p ?? {};
		const at = new Date(host.now()).toISOString();
		for (const rows of choicesOf(lost)) {
			const name: Payload = { before, rows: rows as unknown as Payload[] };
			const aside: Aside = {
				id: core.print(name),
				at,
				rows,
				parents: parentsOf(rows, mineOf, (id) => legs.get(id) ?? []),
			};
			await log.setAside(aside);
		}
	}

	/** Changes of this phone that a newer version of the server does not know of: written since the restore, by a phone that had the older copy. */
	function lostUnder({ changed, replaced }: Merged): SetAsideRow[] {
		return [...replaced].flatMap(([id, mine]) => {
			const now = changed.get(id);
			const row =
				id !== idOfHead() && now && !now.bad && lostOf(id, mine, now.p, false);
			return row || [];
		});
	}

	/**
	 * Takes the server's copy of every record it went back on, into `merged`.
	 * `anyway`: at the person's word, of a vault that does not add up. What the
	 * server gives next is then taken whatever its version.
	 */
	async function adopt(
		merged: Merged,
		{ restored, anyway }: { restored: boolean; anyway?: true },
	): Promise<void> {
		const { changed } = merged;
		const head = idOfHead();
		const lost = restored ? lostUnder(merged) : [];
		const taken = new Map<string, Held | null>();
		for (const id of new Set([...held.records.keys(), ...changed.keys()])) {
			const record = changed.has(id) ? changed.get(id) : held.records.get(id);
			// A cleared phone has only the mark of its head: the person decides.
			const isMark = anyway && id === head && record?.theirs;
			// An older version of it, where this phone wrote another.
			const isOther = anyway && record?.bad === "altered" && record.theirs;
			if (!record || !(isApart(record) || isMark || isOther)) continue;
			const { s, p, theirs } = record;
			const row = id !== head && p && lostOf(id, p, theirs ?? null, true);
			if (row) lost.push(row);
			taken.set(id, theirs ? { v: anyway ? 0 : s, s, p: theirs } : null);
		}
		await putAside(lost);
		for (const [id, record] of taken) changed.set(id, record);
	}

	return {
		adopt,
		/** For a restored vault that does not add up, so nothing else of it is settled. */
		keepLostUnder: (merged: Merged) => putAside(lostUnder(merged)),
	};
}
