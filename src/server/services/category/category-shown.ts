/**
 * The reader side of "where may a category be shown": a category may appear on
 * a split its owner created or is a person on. The rule is the SQL function
 * category_shown_on_split (migration 20261127300000), which the public page's
 * totals call too; the read policy states the same rule as a set
 * (categories_shown_to) and a test keeps the two equal. Readers that
 * run as the owner (guests, viewer links, the public page, the audit log) get
 * no row level security, so every category they show passes through here. A
 * pair the function does not confirm, a split that is gone or a lookup that
 * fails is hidden: fail closed. A hidden category leaves no id behind either:
 * the relation and `categoryId` are both null, and another person's share
 * category id is dropped from a split's shares (withoutHiddenCategoryIds).
 */
import { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";

export type CategoryOnSplit = (
	splitId: string,
	categoryId: string | null | undefined,
) => boolean;

const keyOf = (splitId: string, categoryId: string) =>
	JSON.stringify([splitId, categoryId]);

/** Which (split, category) pairs may be shown, asked of the SQL function once. */
export async function shownCategoryPairs(
	pairs: readonly { splitId: string; categoryId: string | null | undefined }[],
): Promise<CategoryOnSplit> {
	const wanted = new Map<string, [string, string]>();
	for (const p of pairs)
		if (p.categoryId)
			wanted.set(keyOf(p.splitId, p.categoryId), [p.splitId, p.categoryId]);
	if (wanted.size === 0) return () => false;
	const rows = await globalDb.$queryRaw<
		{ splitId: string; categoryId: string }[]
	>(Prisma.sql`
		SELECT p."split_id" AS "splitId", p."category_id" AS "categoryId"
		FROM unnest(
			${[...wanted.values()].map((w) => w[0])}::text[],
			${[...wanted.values()].map((w) => w[1])}::text[]
		) AS p("split_id", "category_id")
		WHERE category_shown_on_split(p."category_id", p."split_id")`);
	const shown = new Set(rows.map((r) => keyOf(r.splitId, r.categoryId)));
	return (splitId, categoryId) =>
		!!categoryId && shown.has(keyOf(splitId, categoryId));
}

/** Rows of splits with a `category` relation, with the category (and its id column, when the row has one) dropped where it may not be shown. */
export async function withShownCategory<
	T extends { id: string; category: { id: string } | null },
>(rows: readonly T[]): Promise<T[]> {
	const shown = await shownCategoryPairs(
		rows.map((r) => ({ splitId: r.id, categoryId: r.category?.id })),
	);
	return rows.map((r) =>
		r.category && !shown(r.id, r.category.id)
			? { ...r, category: null, ...("categoryId" in r ? { categoryId: null } : {}) }
			: r,
	);
}

interface ShareRef {
	participantType: string;
	participantId: string;
	categoryId?: string | null;
	categorySource?: unknown;
}

/**
 * A split row as `viewer` may see it: a category the viewer cannot read (the
 * relation is null) leaves no `categoryId`, and a share's category is its
 * person's own, so every share but the viewer's loses `categoryId` and
 * `categorySource`. For a user's own client the relation is already null where
 * row level security hides it, and for a guest withShownCategory nulled it.
 */
export function withoutHiddenCategoryIds<
	T extends {
		category?: { id: string } | null;
		categoryId?: string | null;
		splitParticipants?: readonly ShareRef[];
	},
>(row: T, viewer: { participantType: string; participantId: string }): T {
	const out: Record<string, unknown> = { ...row };
	if (row.category === null && row.categoryId) out.categoryId = null;
	if (row.splitParticipants)
		out.splitParticipants = row.splitParticipants.map((sp) =>
			sp.participantType === viewer.participantType &&
			sp.participantId === viewer.participantId
				? sp
				: {
						...sp,
						...("categoryId" in sp ? { categoryId: null } : {}),
						...("categorySource" in sp ? { categorySource: null } : {}),
					},
		);
	return out as T;
}

/**
 * A split row with no `category` relation (what a write answers with) as
 * `viewer` may see it: `categoryId` only where category_shown_on_split holds
 * for this split, and no one else's share category (withoutHiddenCategoryIds).
 * For every kind of viewer: the write's own client sees the row either way.
 */
export async function withShownSplitRow<
	R extends {
		id: string;
		categoryId?: string | null;
		splitParticipants?: readonly ShareRef[];
	},
>(row: R, viewer: { participantType: string; participantId: string }): Promise<R> {
	const shown = await shownCategoryPairs([
		{ splitId: row.id, categoryId: row.categoryId },
	]);
	const visible =
		row.categoryId && !shown(row.id, row.categoryId)
			? { ...row, categoryId: null }
			: row;
	return withoutHiddenCategoryIds(visible, viewer);
}

/** The answer of a create: its row as withShownSplitRow shows it. */
export async function withShownCreated<
	C extends { transaction: Parameters<typeof withShownSplitRow>[0] },
>(
	made: C,
	viewer: { participantType: string; participantId: string },
): Promise<C> {
	return {
		...made,
		transaction: await withShownSplitRow(made.transaction, viewer),
	};
}

/**
 * Rows that hold a split under `key` (a share and its transaction): the split's
 * category dropped where it may not be shown, and no hidden id left on it.
 * Only a guest or shadow actor needs the rule asked: a user's client has row
 * level security, which applies the same rule.
 */
export async function withShownCategoryOn<
	K extends string,
	R extends Record<
		K,
		{
			id: string;
			category: { id: string } | null;
			categoryId?: string | null;
			splitParticipants?: readonly ShareRef[];
		}
	>,
>(
	rows: readonly R[],
	key: K,
	actor: { participantType: string; participantId: string },
): Promise<R[]> {
	const splits =
		actor.participantType === "user"
			? rows.map((r) => r[key])
			: await withShownCategory(rows.map((r) => r[key]));
	return rows.map((r, i) => ({
		...r,
		[key]: withoutHiddenCategoryIds(splits[i] as R[K], actor),
	}));
}

/** One split's category, or null where it may not be shown (a guest or shadow actor; see withShownCategoryOn). */
export async function shownCategoryOf<
	R extends { id: string; category: { id: string } | null },
>(
	row: R,
	actor: { participantType: string; participantId: string },
): Promise<R["category"]> {
	const [one] = await withShownCategoryOn([{ row }], "row", actor);
	return one?.row.category ?? null;
}

/** A parent with its splits under `key` (a billing period's expenses): their categories checked as in withShownCategoryOn, for every kind of viewer. */
export async function withShownCategoryList<
	K extends string,
	P extends Record<
		K,
		{
			id: string;
			category: { id: string } | null;
			categoryId?: string | null;
			splitParticipants?: readonly ShareRef[];
		}[]
	>,
>(
	parent: P,
	key: K,
	actor: { participantType: string; participantId: string },
): Promise<P> {
	const rows =
		actor.participantType === "user"
			? parent[key]
			: await withShownCategory(parent[key]);
	return {
		...parent,
		[key]: rows.map((r) => withoutHiddenCategoryIds(r, actor)),
	};
}
