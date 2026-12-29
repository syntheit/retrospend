// A write over an account that lost records for good: the person gave them up.
// The handlers count on every row an entry names, so the write runs on the rows
// that are left, made to hold together, as every read does. What it changed of
// them is then laid on the rows as they are: a row it did not touch still names
// the lost one, and nothing that was made up for the run is stored. A row it did
// change is stored as the run had it, without the name: the record is gone.
import {
	isRecordModel,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import { removeRow } from "./keep-tables";
import type { Rows } from "./rows";
import type { Outcome, RowChange } from "./types";
import { textsIn } from "./unread";

/** What moves on a row when others are put in another order around it. */
const PLACE: ReadonlySet<string> = new Set([
	"sortOrder",
	"updatedAt",
	"version",
]);
const isOnlyMoved = ({ before, after }: RowChange) =>
	!!before &&
	!!after &&
	Object.keys(after).every(
		(column) =>
			PLACE.has(column) ||
			JSON.stringify(before[column]) === JSON.stringify(after[column]),
	);

const nameOf = ({ table, id }: { table: string; id: string }) =>
	`${table}:${id}`;
/** A row that names another comes later in the inventory. */
const rank = ({ table }: RowChange) =>
	(SEALED_MODELS as readonly string[]).indexOf(table);

/** `input`: what the write was asked, which says whether it is about a row that was only made up. */
export async function runOnWhatIsLeft(
	rows: Rows,
	input: unknown,
	run: () => Promise<Outcome>,
): Promise<Outcome> {
	const asTheyAre = rows.begin();
	const madeAgain = new Set(rows.loosen().map(nameOf));
	const start = rows.begin();
	const outcome = await run();
	const changes = outcome.ok ? rows.db().changesSince(start) : [];
	rows.rollback(asTheyAre);

	const own = changes.filter((change) => !madeAgain.has(nameOf(change)));
	const named = new Set(textsIn(input));
	const isOfNoRow = changes.some(
		(change) =>
			madeAgain.has(nameOf(change)) &&
			named.has(change.id) &&
			!isOnlyMoved(change),
	);
	// It was given up: there is no record to write that to. A change of the whole
	// budget goes on without it.
	if (isOfNoRow)
		return { ok: false, error: { code: "not_found", status: 404 } };
	const db = rows.db();
	const gone = own.filter(({ after }) => !after);
	// By the database's own rules, so what hangs on such a row goes with it, also
	// what the run was not shown.
	for (const change of gone.sort((a, b) => rank(b) - rank(a)))
		if (isRecordModel(change.table)) await removeRow(db, change);
		else db.unload([change]);
	db.load(
		own.flatMap(({ table, id, after }) =>
			after ? [{ table, id, row: after }] : [],
		),
	);
	return outcome;
}
