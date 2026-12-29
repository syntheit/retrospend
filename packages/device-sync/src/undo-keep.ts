// What the undo of a Keep takes out. The rows themselves say it, as they are
// when the undo runs, and not what happened to them since the Keep:
//
// - CHOSEN: a row the choice lists as lost. It goes, always, or nothing of the
//   undo happens: it is refused when somebody changed the row (`changed_since`)
//   or when a row that stays uses it (`still_used`). An undo that says ok took
//   out every chosen row that a Keep of this phone put in; what another phone
//   put in is not in the token, and is left.
// - BROUGHT ALONG: a row the Keep put in only because a chosen one names it, as
//   the account of a transfer. It goes when nothing uses it any more. In doubt
//   it stays, and the undo is no less done: something else uses it; somebody
//   changed it; another Keep that stands has it as a chosen row; or records are
//   missing, and one of them might use it. What is left then is an account or a
//   category nobody uses, which the person had before the restore and can
//   delete. The other way round an entry would lose its category, or its money,
//   without a word.
// - BROUGHT ALONG, BUT NO BYSTANDER: what a chosen row is part of, as the expense
//   of a lone leg, and what itself uses a chosen row, as the main envelope of a
//   group. It goes as a chosen row does: half of it would be left otherwise, an
//   expense that moves no money, or it would keep the chosen row here for good.
//   It also goes when the run that lists did not see it: the Keep may bring it
//   in only as it is sent, over somebody's deletion. The listing has its copy, so
//   the next Keep brings it once more. When another Keep that stands has it as a
//   chosen row, it stays with that one: what goes from it is listed.
//
//   On an account with a record that was given up, records are missing for good,
//   so what a Keep brings along stays, a recurring expense that goes on posting
//   among it (docs/security/threat-model.md, section 6).
//
// Rows that name each other go together, and what the app makes again by itself
// uses nothing (namers.ts). The run on the view writes what is listed again. The
// run that sends it may see other rows, so of the bystanders it takes out only what
// was listed: one row too many in a list is told, one too few is a silent loss.
import { columnsApart, wholesOf } from "./aside";
import {
	CannotKeep,
	type IsUnknown,
	type Row,
	type Tables,
} from "./keep-tables";
import { nameOf, usedBy, usersOf } from "./namers";
import type { SetAsideRow } from "./types";

/** What the undo has to know beyond the rows. */
export interface Undoing {
	/** Another Keep that stands has this row as a chosen one. */
	isChosen(name: string): boolean;
	/** Records are missing: nobody can say what they use. */
	isIncomplete: boolean;
	/** The brought-along rows that were listed when the person asked; none on the run that lists them. */
	took?: readonly string[];
}
/** The rows that go. */
export interface Going {
	rows: SetAsideRow[];
	/** The ones among them that were brought along, by name. */
	took: string[];
}

const nameIn = ({ table, rowId }: SetAsideRow) => nameOf(table, rowId);

/** What the rows that this undo puts back or edits use once it is through, by their name. */
async function usesAfter(
	tables: Tables,
	rows: readonly SetAsideRow[],
): Promise<Map<string, string[]>> {
	const uses = new Map<string, string[]>();
	for (const { table, rowId, change, mine, columns } of rows) {
		if (change === "removed" || !mine) continue;
		const now = await tables.find(table, mine);
		const back = Object.fromEntries((columns ?? []).map((c) => [c, mine[c]]));
		const after = change === "edited" && now ? { ...now, ...back } : mine;
		uses.set(nameOf(table, rowId), usedBy(table, after));
	}
	return uses;
}

/**
 * The rows that go with the chosen ones whatever else there is: the chosen ones,
 * what one of them is part of, and what came along and uses one of them, which
 * would keep it here for good. Not what another Keep that stands has as chosen.
 */
function withChosen(
	out: readonly SetAsideRow[],
	isChosen: Undoing["isChosen"],
): Set<string> {
	const must = new Set(out.filter((r) => !r.brought).map(nameIn));
	const along = out.filter((r) => r.brought && !isChosen(nameIn(r)));
	for (let had = -1; had !== must.size; ) {
		had = must.size;
		const wholes = out.filter((r) => must.has(nameIn(r))).flatMap(wholesOf);
		for (const row of along)
			if (
				wholes.includes(nameIn(row)) ||
				usedBy(row.table, row.was as Row).some((name) => must.has(name))
			)
				must.add(nameIn(row));
	}
	return must;
}

/** What of the token's `rows` goes, in the order of `out`, the ones it put in; throws why it cannot. */
export async function whatGoes(
	tables: Tables,
	out: readonly SetAsideRow[],
	rows: readonly SetAsideRow[],
	isUnknown: IsUnknown,
	{ isChosen, isIncomplete, took }: Undoing,
): Promise<Going> {
	const chosen: SetAsideRow[] = [];
	const brought: SetAsideRow[] = [];
	const must = withChosen(out, isChosen);
	for (const row of out) {
		const { table, was } = row;
		const now = await tables.find(table, was as Row);
		// One that nobody here can read is not gone: another phone may put it back.
		if (!now && !row.brought && isUnknown(table, was as Row))
			throw new CannotKeep("record_unreadable");
		if (!now) continue;
		const isChanged = columnsApart(table, now, was as Row).length > 0;
		const name = nameIn(row);
		if (must.has(name)) {
			if (isChanged) throw new CannotKeep("changed_since");
			chosen.push(row);
			continue;
		}
		const mayGo = !isChosen(name) && (!took || took.includes(name));
		if (mayGo && !isChanged && !isIncomplete) brought.push(row);
	}

	const users = await usersOf(tables, [...chosen, ...brought]);
	for (const [name, uses] of await usesAfter(tables, rows))
		users.set(name, uses);
	const going = new Set([...chosen, ...brought].map(nameIn));
	const isUsed = (name: string) =>
		[...users].some(([user, uses]) => !going.has(user) && uses.includes(name));
	// One that stays may keep the next.
	for (let left = -1; left !== going.size; ) {
		left = going.size;
		for (const name of brought.map(nameIn))
			if (isUsed(name)) going.delete(name);
	}
	if (chosen.map(nameIn).some(isUsed)) throw new CannotKeep("still_used");
	return {
		rows: out.filter((row) => going.has(nameIn(row))),
		took: out.filter((r) => r.brought && going.has(nameIn(r))).map(nameIn),
	};
}
