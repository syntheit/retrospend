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
import type { Prisma } from "~prisma";
import type { Owner } from "./records";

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

/**
 * Takes the ids out of every entry, on the owner connection, before the
 * categories and envelopes go. Raw SQL both ways: the sealed text in `changes`
 * stays the ciphertext it is.
 */
export async function clearAuditIds(tx: Tx, owner: Owner): Promise<void> {
	const { userId, books } = owner;
	const mine = await tx.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "category" WHERE "userId" = ${userId}
		UNION ALL
		SELECT "id" FROM "envelope" WHERE "bookId" = ANY(${[...books]}::text[])`;
	const own = new Set(mine.map((r) => r.id));
	const entries = await tx.$queryRaw<
		{ id: string; authored: boolean; changes: Json }[]
	>`
		SELECT a."id", a."changes",
		       (a."actorType" = 'user' AND a."actorId" = ${userId}) AS "authored"
		FROM "audit_log_entry" a
		WHERE jsonb_typeof(a."changes") = 'object'
		  AND (
		    (a."actorType" = 'user' AND a."actorId" = ${userId})
		    OR EXISTS (
		      SELECT 1 FROM unnest(${PATHS}::jsonpath[]) p,
		        jsonb_path_query(a."changes", p) v
		      WHERE v #>> '{}' = ANY(${[...own]}::text[])
		    )
		  )`;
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
	await tx.$executeRaw`
		UPDATE "audit_log_entry" a SET "changes" = v."changes"
		FROM jsonb_to_recordset(${JSON.stringify(changed)}::jsonb) AS v("id" text, "changes" jsonb)
		WHERE a."id" = v."id"`;
}
