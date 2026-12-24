/**
 * keys.sql.ts on a phone: the same keys with model calls, one source after
 * another, sorted and cut in code. A person's rows are in memory, so there is
 * no page to push down to the database.
 */
import { type Decimal, dec } from "@retrospend/domain/precise-decimal";
import type { ParticipantType, Prisma, Settlement } from "~prisma";
import type * as sql from "./keys.sql";
import { type KeyQuery, payerKeys, type RowKey, sources } from "./query-parts";
import { byKeyDesc, type CursorKey } from "./search";
import { type ActivityKind, NO_CATEGORY } from "./types";

type Db = Prisma.TransactionClient;

/** A row's key, the rows its text is on and the amounts a typed number can match. */
type SourceRow = RowKey & {
	ids: string[];
	amounts: { toString(): string }[];
};

/** `list` as a filter value; an empty pick filters nothing. */
const oneOf = (list: readonly string[] | undefined) =>
	list?.length ? { in: [...list] } : undefined;

/** PERSONAL_KIND_SQL as model filters. */
const KINDS: Partial<Record<ActivityKind, Prisma.ExpenseWhereInput>> = {
	expense: { direction: "OUT", entryKind: "STANDARD" },
	in: {
		direction: "IN",
		entryKind: "STANDARD",
		OR: [{ inType: null }, { inType: { not: "REFUND" } }],
	},
	refund: { direction: "IN", entryKind: "STANDARD", inType: "REFUND" },
	transfer: { entryKind: "NOT_SPENDING" },
};

/** categoryPart: the picked ids, and with NO_CATEGORY the rows `none` says have no category. */
function categoryWhere<W>(
	picked: readonly string[] | undefined,
	none: W[],
): (W | { categoryId: { in: string[] } })[] | undefined {
	if (!picked?.length) return undefined;
	const ids = picked.filter((id) => id !== NO_CATEGORY);
	return [
		{ categoryId: { in: ids } },
		...(picked.includes(NO_CATEGORY) ? none : []),
	];
}

const and = <W>(...parts: (W[] | undefined)[]) =>
	parts.flatMap((OR) => (OR ? [{ OR }] : []));

async function personal(db: Db, k: KeyQuery): Promise<SourceRow[]> {
	const f = k.filter;
	const kinds = f.kinds?.length
		? f.kinds
		: (Object.keys(KINDS) as ActivityKind[]);
	const rows = await db.expense.findMany({
		where: {
			id: k.only?.id,
			userId: k.userId,
			status: "FINALIZED",
			isAmortizedChild: false,
			date: k.bounds,
			currency: oneOf(f.currencies),
			AND: and<Prisma.ExpenseWhereInput>(
				kinds.flatMap((kind) => KINDS[kind] ?? []),
				categoryWhere<Prisma.ExpenseWhereInput>(f.categoryIds, [
					{
						categoryId: null,
						entryKind: "STANDARD",
						OR: [{ direction: "OUT" }, { inType: "REFUND" }],
					},
				]),
			),
		},
		select: { id: true, date: true, createdAt: true, amount: true },
	});
	return rows.map((r) => ({
		src: "p",
		id: r.id,
		date: r.date,
		created: r.createdAt,
		ids: [r.id],
		amounts: [r.amount],
	}));
}

/** keyOf: a party as `type:id`, and back. */
const partyKey = (type: ParticipantType, id: string) => `${type}:${id}`;
function party(key: string) {
	const at = key.indexOf(":");
	return { type: key.slice(0, at) as ParticipantType, id: key.slice(at + 1) };
}

async function shared(db: Db, k: KeyQuery): Promise<SourceRow[]> {
	const f = k.filter;
	const paidBy = (key: string) => {
		const { type, id } = party(key);
		return { paidByType: type, paidById: id };
	};
	const onIt = (key: string): Prisma.SharedTransactionWhereInput => {
		const { type, id } = party(key);
		return {
			splitParticipants: { some: { participantType: type, participantId: id } },
		};
	};
	const me = { participantType: "user", participantId: k.userId } as const;
	const rows = await db.sharedTransaction.findMany({
		where: {
			id: k.only?.id,
			splitParticipants: { some: me },
			date: k.bounds,
			currency: oneOf(f.currencies),
			projectId: oneOf(f.projectIds),
			AND: and<Prisma.SharedTransactionWhereInput>(
				[{ projectId: null }, { projectId: { notIn: k.excludedProjectIds } }],
				categoryWhere<Prisma.SharedTransactionWhereInput>(f.categoryIds, [
					{ categoryId: null },
					{ category: { isNot: { userId: k.userId } } },
				]),
				f.people?.length
					? f.people.flatMap((key) => [paidBy(key), onIt(key)])
					: undefined,
				f.paidBy?.length ? payerKeys(k).map(paidBy) : undefined,
			),
		},
		select: {
			id: true,
			date: true,
			createdAt: true,
			amount: true,
			splitParticipants: { where: me, select: { shareAmount: true } },
		},
	});
	return rows.map((r) => ({
		src: "s",
		id: r.id,
		date: r.date,
		created: r.createdAt,
		ids: [r.id],
		amounts: [r.amount, ...r.splitParticipants.map((p) => p.shareAmount)],
	}));
}

/** One payment: the settlement rows of a group in one currency (paymentGroups). */
function paymentRow(key: string, rows: Settlement[], me: string) {
	const least = (values: string[]) => values.sort()[0] as string;
	const from = (s: Settlement) =>
		partyKey(s.fromParticipantType, s.fromParticipantId);
	const to = (s: Settlement) =>
		partyKey(s.toParticipantType, s.toParticipantId);
	const date = new Date(Math.min(...rows.map((s) => s.initiatedAt.getTime())));
	return {
		row: {
			src: "g" as const,
			id: key,
			date,
			created: date,
			ids: rows.map((s) => s.id).sort(),
			amounts: [
				rows.reduce<Decimal>((sum, s) => sum.plus(String(s.amount)), dec(0)),
			],
		},
		currency: (rows[0] as Settlement).currency,
		payer: least(rows.map(from)),
		other: least(rows.map((s) => (from(s) === me ? to(s) : from(s)))),
		projectIds: rows.map((s) => s.projectId),
	};
}

async function payments(db: Db, k: KeyQuery): Promise<SourceRow[]> {
	const f = k.filter;
	const me = partyKey("user", k.userId);
	const mine = await db.settlement.findMany({
		where: {
			isOffset: false,
			kind: "PAYMENT",
			status: { not: "REJECTED" },
			OR: [
				{ fromParticipantType: "user", fromParticipantId: k.userId },
				{ toParticipantType: "user", toParticipantId: k.userId },
			],
		},
	});
	const groups = new Map<string, Settlement[]>();
	for (const s of mine) {
		const key = `${s.paymentGroupId ?? s.id}|${s.currency}`;
		groups.set(key, [...(groups.get(key) ?? []), s]);
	}
	const picks = (list: readonly string[] | undefined, value: string) =>
		!list?.length || list.includes(value);
	return [...groups]
		.map(([key, rows]) => paymentRow(key, rows, me))
		.filter(
			({ row, currency, payer, other, projectIds }) =>
				(!k.only || k.only.id === row.id) &&
				(!k.bounds.gte || row.date >= k.bounds.gte) &&
				(!k.bounds.lt || row.date < k.bounds.lt) &&
				!projectIds.every((id) => id && k.excludedProjectIds.includes(id)) &&
				(!f.projectIds?.length ||
					projectIds.some((id) => id && f.projectIds?.includes(id))) &&
				picks(f.currencies, currency) &&
				picks(f.people, other) &&
				(!f.paidBy?.length || payerKeys(k).includes(payer)),
		)
		.map(({ row }) => row);
}

const SOURCES = { personal, shared, payment: payments } as const;

async function rowsOf(
	db: Db,
	k: KeyQuery,
	names: readonly sql.SourceName[],
): Promise<SourceRow[]> {
	if (k.filter.q?.trim())
		throw new Error("A phone searches text through search-scan.ts");
	const rows: SourceRow[] = [];
	for (const name of names) rows.push(...(await SOURCES[name](db, k)));
	return rows.sort(byKeyDesc);
}

const wanted = (k: KeyQuery) => {
	const w = sources(k);
	return (Object.keys(SOURCES) as sql.SourceName[]).filter((name) => w[name]);
};

const cut = (rows: SourceRow[], after: CursorKey | null, take: number) =>
	rows.filter((r) => !after || byKeyDesc(r, after) > 0).slice(0, take);

const keyOnly = ({ src, id, date, created }: SourceRow): RowKey => ({
	src,
	id,
	date,
	created,
});

export const selectKeys: typeof sql.selectKeys = async (db, k, after, take) =>
	cut(await rowsOf(db, k, wanted(k)), after, take).map(keyOnly);

export const countRows: typeof sql.countRows = async (db, k) =>
	(await rowsOf(db, k, wanted(k))).length;

export const selectCandidates: typeof sql.selectCandidates = async (
	db,
	source,
	k,
	page,
	amounts,
) =>
	cut(await rowsOf(db, k, [source]), page.after, page.take).map((r) => ({
		...keyOnly(r),
		ids: r.ids,
		amountHit: r.amounts.some((a) =>
			amounts.some((typed) => dec(String(a)).eq(typed)),
		),
	}));
