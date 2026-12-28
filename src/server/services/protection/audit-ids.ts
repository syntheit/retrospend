/**
 * The ids of a person's categories and envelopes inside the history of shared
 * costs. An entry's `changes` is read by everyone on the cost, and an id there
 * ties shares to each other and to a sealed record, so turning protection on
 * takes them out. Nothing needs them back: an undo reads its own stash, a
 * payment's undo reads `previous` (rows of a claim, which never have an
 * envelope, compared with the stored row, so it is left alone), and history
 * then shows no category for the entry.
 *
 * Entries of other people hold them too (deleting a split keeps every share as
 * it was), so an id is found by what it is, whoever wrote the entry. An id
 * nobody has anymore (a category deleted since) goes when the person wrote the
 * entry or the share was theirs. Another person's id always stays.
 */
import { db, type db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";
import { takeRows } from "./held-rows";
import { type Owner, ownerOf } from "./records";

type Tx = Prisma.TransactionClient;
type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The keys that name a category or an envelope, and what goes with each. */
const SEALED_KEYS: Readonly<Record<string, readonly string[]>> = {
	categoryId: ["categorySource"],
	envelopeId: [],
	budgetEnvelopeId: ["budgetRouting"],
	forgiveEnvelopeId: [],
};

/** Where `withoutOwnIds` looks, for SQL: the entry, both sides of a diff, and each share. */
const PATHS = Object.keys(SEALED_KEYS).flatMap((key) => [
	`$."${key}"`,
	`$."${key}".*`,
	`$.splitParticipants[*]."${key}"`,
]);

/** The ids a value holds: itself, or both sides of a `{ old, new }` diff. */
const idsOf = (value: unknown): string[] =>
	(isObject(value) ? [value.old, value.new] : [value]).filter(
		(v): v is string => typeof v === "string",
	);

/** `node` without the sealed keys whose value `goes` names. */
function without(node: Json, goes: (id: string) => boolean): Json {
	const gone = Object.entries(SEALED_KEYS).flatMap(([key, tied]) =>
		idsOf(node[key]).some(goes) ? [key, ...tied] : [],
	);
	return Object.fromEntries(
		Object.entries(node).filter(([key]) => !gone.includes(key)),
	);
}

/** `changes` without the person's own category and envelope ids. */
export function withoutOwnIds(
	changes: Json,
	entry: {
		userId: string;
		/** The person wrote the entry. */
		authored: boolean;
		/** The person's categories and envelopes. */
		own: ReadonlySet<string>;
		/** Every id in the entry that is another person's. */
		others: ReadonlySet<string>;
	},
): Json {
	const { userId, authored, own, others } = entry;
	const goes = (theirs: boolean) => (id: string) =>
		own.has(id) || (theirs && !others.has(id));
	const next = without(changes, goes(authored));
	if (Array.isArray(next.splitParticipants))
		next.splitParticipants = next.splitParticipants.map((share: unknown) =>
			isObject(share)
				? without(
						share,
						goes(
							share.participantType === "user" &&
								share.participantId === userId,
						),
					)
				: share,
		);
	return next;
}

/** An entry written after a search began is looked at again: no transaction of the app is open this long. */
const SEARCH_MARGIN_MS = 60 * 60 * 1000;

/** The person's categories and envelopes. */
async function ownIds(
	db: Pick<typeof globalDb, "$queryRaw">,
	{ userId, books }: Owner,
): Promise<string[]> {
	const mine = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "category" WHERE "userId" = ${userId}
		UNION ALL
		SELECT "id" FROM "envelope" WHERE "bookId" = ANY(${[...books]}::text[])`;
	return mine.map((r) => r.id);
}

const names = (own: readonly string[]) => Prisma.sql`EXISTS (
	SELECT 1 FROM unnest(${PATHS}::jsonpath[]) p,
		jsonb_path_query("changes", p) v
	WHERE v #>> '{}' = ANY(${[...own]}::text[]))`;

/** The entries found before the locks, and the time from which the log is read again under them. */
export interface AuditSearch {
	readonly entries: readonly string[];
	readonly since: Date;
}

/**
 * Finds the entries that name a category or an envelope of the person's,
 * whoever wrote them. It reads the whole server's log, so it runs before the
 * commit takes a lock.
 */
export async function findAuditEntries(userId: string): Promise<AuditSearch> {
	const since = new Date(Date.now() - SEARCH_MARGIN_MS);
	const own = await ownIds(db, await ownerOf(db, userId));
	const found = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "audit_log_entry" WHERE ${names(own)}`;
	return { entries: found.map((r) => r.id), since };
}

/**
 * Takes every entry that may name one, on the owner connection, before any is
 * read, and returns their ids: the ones the search found, the person's own, and
 * what was written since it began, each found through an index. An entry can
 * name two people, and `clearAuditIds` writes back what it read: without the
 * lock it would bring back an id that the other one's turn-on just took out. One
 * that somebody holds ends the attempt (held-rows.ts). Call it under the locks
 * of `lockRecords`: whoever would write one more that names a row of the
 * person's waits for one of those. The set of categories and envelopes is the
 * one the search used, or the digest refuses.
 */
export async function takeAuditEntries(
	tx: Tx,
	owner: Owner,
	search: AuditSearch,
): Promise<string[]> {
	const own = await ownIds(tx, owner);
	const since = await tx.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "audit_log_entry"
		WHERE "timestamp" >= ${search.since.toISOString()}::timestamp AND ${names(own)}
		UNION
		SELECT "id" FROM "audit_log_entry"
		WHERE "actorType" = 'user' AND "actorId" = ${owner.userId}`;
	const ids = [...new Set([...search.entries, ...since.map((r) => r.id)])];
	await takeRows(
		tx,
		Prisma.raw('"audit_log_entry"'),
		Prisma.sql`"id" = ANY(${ids}::text[])`,
		"NO KEY UPDATE",
	);
	return ids;
}

/**
 * Takes the ids out of the entries `takeAuditEntries` holds, on the owner
 * connection, before the categories and envelopes go. Raw SQL both ways: the
 * sealed text in `changes` stays the ciphertext it is.
 */
export async function clearAuditIds(
	tx: Tx,
	owner: Owner,
	ids: readonly string[],
): Promise<void> {
	const { userId } = owner;
	const own = new Set(await ownIds(tx, owner));
	const entries = await tx.$queryRaw<
		{ id: string; authored: boolean; changes: Json }[]
	>`
		SELECT "id", "changes",
		       ("actorType" = 'user' AND "actorId" = ${userId}) AS "authored"
		FROM "audit_log_entry"
		WHERE "id" = ANY(${[...ids]}::text[]) AND jsonb_typeof("changes") = 'object'`;
	if (entries.length === 0) return;
	const namedIn = (node: Json) =>
		Object.keys(SEALED_KEYS).flatMap((key) => idsOf(node[key]));
	const named = entries.flatMap(({ changes }) => [
		...namedIn(changes),
		...[changes.splitParticipants].flat().filter(isObject).flatMap(namedIn),
	]);
	const others = new Set(
		(
			await tx.$queryRaw<{ id: string }[]>`
				SELECT "id" FROM "category" WHERE "id" = ANY(${named}::text[])
				UNION ALL
				SELECT "id" FROM "envelope" WHERE "id" = ANY(${named}::text[])`
		)
			.map((r) => r.id)
			.filter((id) => !own.has(id)),
	);
	const changed = entries.flatMap(({ id, authored, changes }) => {
		const next = withoutOwnIds(changes, { userId, authored, own, others });
		return JSON.stringify(next) === JSON.stringify(changes)
			? []
			: [{ id, changes: next }];
	});
	// The ids twice: the recordset alone tells the planner nothing, and it reads the whole log.
	await tx.$executeRaw`
		UPDATE "audit_log_entry" a SET "changes" = v."changes"
		FROM jsonb_to_recordset(${JSON.stringify(changed)}::jsonb) AS v("id" text, "changes" jsonb)
		WHERE a."id" = v."id" AND a."id" = ANY(${changed.map((c) => c.id)}::text[])`;
}
