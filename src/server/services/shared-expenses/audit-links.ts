/**
 * The ids of a person's own categories and envelopes inside a change record of
 * the shared history. Everyone on the cost reads the record, and one id on
 * several entries groups that person's expenses, so a reader gets only the ids
 * of their own. An id nobody has anymore belongs to no reader and goes too.
 */
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import type { PrismaClient } from "~prisma";
import { ownCategoryWhere } from "../category/own";

type Json = Record<string, unknown>;

/** The columns that name one, and the name an old forgive entry used. */
const LINK_KEYS = new Set([
	...Object.values(SEALED_COLUMNS).flatMap(({ refs }) => Object.keys(refs)),
	"envelopeId",
]);

const isObject = (value: unknown): value is Json =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The ids under a link key: the value itself, or both sides of an edit. */
const idsOf = (value: unknown): string[] =>
	(isObject(value) ? Object.values(value) : [value]).filter(
		(v): v is string => typeof v === "string",
	);

function linkIds(node: unknown): string[] {
	if (Array.isArray(node)) return node.flatMap(linkIds);
	if (!isObject(node)) return [];
	return Object.entries(node).flatMap(([key, value]) =>
		LINK_KEYS.has(key) ? idsOf(value) : linkIds(value),
	);
}

/** Says where the id beside it came from, so it goes when the id does. */
const PAIRED: Record<string, string> = { categorySource: "categoryId" };

function without(node: unknown, mine: ReadonlySet<string>): unknown {
	if (Array.isArray(node)) return node.map((n) => without(n, mine));
	if (!isObject(node)) return node;
	const hidden = (key: string) =>
		LINK_KEYS.has(key) && !idsOf(node[key]).every((id) => mine.has(id));
	return Object.fromEntries(
		Object.entries(node).flatMap(([key, value]) => {
			if (hidden(key) || hidden(PAIRED[key] ?? "")) return [];
			return [[key, LINK_KEYS.has(key) ? value : without(value, mine)]];
		}),
	);
}

/** Change records as `userId` may read them. */
export async function withoutOthersLinks(
	db: Pick<PrismaClient, "category" | "envelope">,
	userId: string,
	records: ReadonlyMap<string, Json | null>,
): Promise<Map<string, Json | null>> {
	const ids = [...new Set([...records.values()].flatMap(linkIds))];
	const own =
		ids.length === 0
			? []
			: [
					...(await db.category.findMany({
						where: ownCategoryWhere(userId, ids),
						select: { id: true },
					})),
					...(await db.envelope.findMany({
						where: { id: { in: ids }, book: { createdById: userId } },
						select: { id: true },
					})),
				];
	const mine = new Set(own.map((r) => r.id));
	return new Map(
		[...records].map(([id, changes]) => [
			id,
			without(changes, mine) as Json | null,
		]),
	);
}
