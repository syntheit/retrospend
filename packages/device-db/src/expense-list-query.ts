/**
 * The device's twin of services/expense-list/query.ts: the page of row keys
 * and the count, with plain Prisma calls and one grouping in code. The server
 * keeps its UNION for speed; both take the same KeyQuery.
 */
import type { CursorKey } from "~/server/services/expense-list/search";
import { amountCandidates, byKeyDesc, foldColumn, foldText } from "~/server/services/expense-list/search";
import { NO_CATEGORY } from "~/server/services/expense-list/types";
import {
	type KeyQuery,
	payerKeys,
	type RowKey,
	sources,
} from "~/server/services/expense-list/query-parts";
import type { Prisma } from "~prisma";

export type { KeyQuery, ListBounds, RowKey } from "~/server/services/expense-list/query-parts";
type Db = Prisma.TransactionClient;

const has = (l?: readonly unknown[]): l is readonly unknown[] => !!l?.length;
const KIND: Record<string, Prisma.ExpenseWhereInput> = {
	expense: { direction: "OUT", entryKind: "STANDARD" },
	in: { direction: "IN", entryKind: "STANDARD", OR: [{ inType: null }, { inType: { not: "REFUND" } }] },
	refund: { direction: "IN", entryKind: "STANDARD", inType: "REFUND" },
	transfer: { entryKind: "NOT_SPENDING" },
};
const party = (key: string) => {
	const at = key.indexOf(":");
	return { type: key.slice(0, at) as "user", id: key.slice(at + 1) };
};

export async function allKeys(db: Db, k: KeyQuery): Promise<RowKey[]> {
	const w = sources(k);
	const f = k.filter;
	// Rows are open text here, so the search folds and compares in code, as search-scan.ts does.
	const needle = f.q?.trim() && !k.matched ? foldText(f.q.trim()) : null;
	const typed = needle === null ? [] : amountCandidates(f.q as string).map((n) => Number(n));
	const hit = (texts: (string | null)[], amounts: { toString(): string }[]) =>
		needle === null || texts.some((t) => foldColumn(t ?? "").includes(needle)) || amounts.some((a) => typed.includes(Number(a)));
	const picked = (f.categoryIds ?? []).filter((id) => id !== NO_CATEGORY);
	const none = f.categoryIds?.includes(NO_CATEGORY);
	const currency = has(f.currencies) ? { in: [...f.currencies] as string[] } : undefined;
	const out: RowKey[] = [];
	if (w.personal) {
		const kinds = f.kinds?.length ? f.kinds : Object.keys(KIND);
		const rows = await db.expense.findMany({
			where: {
				userId: k.userId, status: "FINALIZED", isAmortizedChild: false, date: k.bounds, currency, id: k.only?.id,
				AND: [
					{ OR: kinds.flatMap((x) => KIND[x] ?? []) },
					...(has(f.categoryIds)
						? [{ OR: [
								{ categoryId: { in: picked } },
								...(none ? [{ categoryId: null, entryKind: "STANDARD" as const, OR: [{ direction: "OUT" as const }, { inType: "REFUND" as const }] }] : []),
							] }]
						: []),
				],
			},
			select: { id: true, date: true, createdAt: true, title: true, description: true, location: true, amount: true },
		});
		for (const r of rows) if (hit([r.title, r.description, r.location], [r.amount])) out.push({ src: "p", id: r.id, date: r.date, created: r.createdAt });
	}
	if (w.shared) {
		const rows = await db.sharedTransaction.findMany({
			where: {
				splitParticipants: { some: { participantType: "user", participantId: k.userId } },
				date: k.bounds, currency, id: k.only?.id,
				AND: [
					{ OR: [{ projectId: null }, { projectId: { notIn: k.excludedProjectIds } }] },
					...(has(f.projectIds) ? [{ projectId: { in: [...f.projectIds] as string[] } }] : []),
					...(has(f.categoryIds)
						? [{ OR: [
								{ categoryId: { in: picked } },
								...(none ? [{ categoryId: null }, { category: { is: { userId: { not: k.userId } } } }] : []),
							] }]
						: []),
					...(has(f.people)
						? [{ OR: (f.people as string[]).map(party).flatMap((p) => [
								{ paidByType: p.type, paidById: p.id },
								{ splitParticipants: { some: { participantType: p.type, participantId: p.id } } },
							]) }]
						: []),
					...(has(f.paidBy) ? [{ OR: payerKeys(k).map(party).map((p) => ({ paidByType: p.type, paidById: p.id })) }] : []),
				],
			},
			select: {
				id: true, date: true, createdAt: true, description: true, notes: true, amount: true,
				splitParticipants: { where: { participantType: "user", participantId: k.userId }, select: { shareAmount: true } },
			},
		});
		for (const r of rows) if (hit([r.description, r.notes], [r.amount, ...r.splitParticipants.map((x) => x.shareAmount)])) out.push({ src: "s", id: r.id, date: r.date, created: r.createdAt });
	}
	if (w.payment) {
		const me = `user:${k.userId}`;
		const rows = await db.settlement.findMany({ where: { isOffset: false, kind: "PAYMENT", status: { not: "REJECTED" } } });
		const groups = new Map<string, typeof rows>();
		for (const s of rows) {
			const from = `${s.fromParticipantType}:${s.fromParticipantId}`;
			const to = `${s.toParticipantType}:${s.toParticipantId}`;
			if (from !== me && to !== me) continue;
			const key = `${s.paymentGroupId ?? s.id}|${s.currency}`;
			groups.set(key, [...(groups.get(key) ?? []), s]);
		}
		for (const [key, g] of groups) {
			if (g.every((s) => s.projectId && k.excludedProjectIds.includes(s.projectId))) continue;
			const min = (xs: string[]) => xs.reduce((a, b) => (b < a ? b : a));
			const date = new Date(Math.min(...g.map((s) => s.initiatedAt.getTime())));
			const other = min(g.map((s) => { const from = `${s.fromParticipantType}:${s.fromParticipantId}`; return from === me ? `${s.toParticipantType}:${s.toParticipantId}` : from; }));
			const payer = min(g.map((s) => `${s.fromParticipantType}:${s.fromParticipantId}`));
			if (k.bounds.gte && date < k.bounds.gte) continue;
			if (k.bounds.lt && date >= k.bounds.lt) continue;
			if (has(f.projectIds) && !g.some((s) => s.projectId && f.projectIds?.includes(s.projectId))) continue;
			if (has(f.currencies) && !f.currencies.includes(g[0]?.currency as string)) continue;
			if (has(f.people) && !f.people.includes(other)) continue;
			if (has(f.paidBy) && !payerKeys(k).includes(payer)) continue;
			if (k.only && k.only.id !== key) continue;
			const least = (xs: (string | null)[]) => min(xs.filter((x): x is string => x !== null).concat("\uffff")).replace("\uffff", "");
			if (!hit([`${least(g.map((s) => s.note))} ${least(g.map((s) => s.paymentMethod))}`], [g.reduce((a, s) => a + Number(s.amount), 0)])) continue;
			out.push({ src: "g", id: key, date, created: date });
		}
	}
	return out.sort(byKeyDesc);
}

export async function pageKeys(db: Db, k: KeyQuery, after: CursorKey | null, take: number): Promise<RowKey[]> {
	const keys = k.matched ?? (await allKeys(db, k));
	return keys.filter((r) => !after || byKeyDesc(r, after) > 0).slice(0, take);
}
export async function countKeys(db: Db, k: KeyQuery): Promise<number> {
	return (k.matched ?? (await allKeys(db, k))).length;
}
