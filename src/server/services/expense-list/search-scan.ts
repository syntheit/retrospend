/**
 * The app-layer path of the Activity text search, taken once the field
 * encryption epoch exists (`searchesInAppLoaded`, decided once per request in
 * index.ts): titles, descriptions and notes may be ciphertext, which Postgres
 * cannot match. Each source is scanned newest first by the page's own key, in
 * batches (scan-batches.ts), over every row: SQL picks the rows by every other
 * filter and says which typed amounts hit, model reads open the text by id
 * (each cell with its own key), and the match runs here. listActivity runs it
 * before its main transaction and hands the keys over as `KeyQuery.matched`.
 * The SQL path matches with `lower(translate(col, FOLD_FROM, FOLD_TO)) LIKE
 * '%q%'`; foldColumn is that.
 */
import type { Prisma } from "~prisma";
import { readInChunks, type ScanClient, scanBatches } from "../scan-batches";
import { type SourceName, selectCandidates } from "./keys.sql";
import { type KeyQuery, type RowKey, sources } from "./query-parts";
import {
	amountCandidates,
	byKeyDesc,
	type CursorKey,
	foldColumn,
	foldText,
} from "./search";

type Tx = Prisma.TransactionClient;

type Texts = { id: string; texts: string[] };

type Search = { needle: string; amounts: string[] };

/**
 * Per source, the text of the rows a batch names (keys.sql.ts), read through
 * the model so it is opened. A payment's words are per settlement row, its
 * note, a space and its method, as the SQL path builds them from min(note) and
 * min(method), so every payment the SQL path matches is matched here too.
 */
const TEXTS: Record<
	SourceName,
	(tx: Tx, userId: string, ids: string[]) => Promise<Texts[]>
> = {
	async personal(tx: Tx, userId: string, ids: string[]) {
		const rows = await tx.expense.findMany({
			where: { id: { in: ids }, userId },
			select: { id: true, title: true, description: true, location: true },
		});
		return rows.map((e) => ({
			id: e.id,
			texts: [e.title, e.description ?? "", e.location ?? ""],
		}));
	},
	async shared(tx: Tx, _userId: string, ids: string[]) {
		const rows = await tx.sharedTransaction.findMany({
			where: { id: { in: ids } },
			select: { id: true, description: true, notes: true },
		});
		return rows.map((t) => ({
			id: t.id,
			texts: [t.description, t.notes ?? ""],
		}));
	},
	async payment(tx: Tx, _userId: string, ids: string[]) {
		const rows = await tx.settlement.findMany({
			where: { id: { in: ids } },
			select: { id: true, note: true, paymentMethod: true },
		});
		return rows.map((s) => ({
			id: s.id,
			texts: [`${s.note ?? ""} ${s.paymentMethod ?? ""}`],
		}));
	},
};

/**
 * One source's matches after `start`, newest first, until `stop` of them.
 * Payments re-aggregate the caller's settlements for every batch; a person
 * has hundreds to low thousands of them, so that is one or two batches. A row
 * read twice (its date edited between batches) counts once.
 */
async function scanSource(
	db: ScanClient,
	k: KeyQuery,
	name: SourceName,
	search: Search,
	scan: { start: CursorKey | null; stop: number; batch?: number },
): Promise<RowKey[]> {
	const found = new Map<string, RowKey>();
	await scanBatches(db, k.userId, {
		batch: scan.batch,
		start: scan.start,
		read: async (tx, after, take) => {
			const rows = await selectCandidates(
				tx,
				name,
				k,
				{ after, take },
				search.amounts,
			);
			const unread = rows.flatMap((r) => (r.amountHit ? [] : r.ids));
			const texts = new Map(
				(
					await readInChunks(unread, take, (ids) =>
						TEXTS[name](tx, k.userId, ids),
					)
				).map((t) => [t.id, t.texts]),
			);
			return rows.map(({ ids, amountHit, ...key }) => ({
				key,
				hit:
					amountHit ||
					ids.some((id) =>
						texts.get(id)?.some((t) => foldColumn(t).includes(search.needle)),
					),
			}));
		},
		cursorOf: (row) => row.key,
		visit: (rows) => {
			for (const { key, hit } of rows)
				if (hit && !found.has(key.id)) found.set(key.id, key);
			return found.size >= scan.stop;
		},
	});
	return [...found.values()];
}

/**
 * The wanted sources with the query's text taken out of the SQL (every other
 * filter stays there), and what the text search looks for.
 */
function prepare(k: KeyQuery) {
	const q = k.filter.q?.trim() ?? "";
	const w = sources(k);
	return {
		plain: { ...k, filter: { ...k.filter, q: undefined } },
		search: { needle: foldText(q), amounts: amountCandidates(q) },
		names: (Object.keys(TEXTS) as SourceName[]).filter((name) => w[name]),
	};
}

/**
 * Every key the search matches after `after`, newest first, with at least
 * the first `stop` of each source: the top N of the union lie in the top N
 * of each source. One source after another, so a request holds one
 * connection at a time.
 */
export async function scanKeys(
	db: ScanClient,
	k: KeyQuery,
	scan: { after: CursorKey | null; stop: number; batch?: number },
): Promise<RowKey[]> {
	const { plain, search, names } = prepare(k);
	const keys: RowKey[] = [];
	for (const name of names)
		keys.push(
			...(await scanSource(db, plain, name, search, {
				start: scan.after,
				stop: scan.stop,
				batch: scan.batch,
			})),
		);
	return keys.sort(byKeyDesc);
}

/** Whether the search matches anything at all; stops at the first match. */
export async function scanAny(
	db: ScanClient,
	k: KeyQuery,
	batch?: number,
): Promise<boolean> {
	const { plain, search, names } = prepare(k);
	for (const name of names) {
		const hits = await scanSource(db, plain, name, search, {
			start: null,
			stop: 1,
			batch,
		});
		if (hits.length) return true;
	}
	return false;
}
