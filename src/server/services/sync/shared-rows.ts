/**
 * The reader behind GET /sync/shared-rows: the shared rows the personal
 * services read when they compute owed, own shares, insights and the budget,
 * found by searching their queries (balance.ts, balance-batch.ts,
 * shared-expense-integration.ts, splits-input.ts, expense-list, needs-you,
 * identity.ts). Which columns leave is
 * packages/api-contract/src/protection/shared-rows.ts.
 *
 * Every read runs on the caller's own client, so row-level security decides
 * what is visible. The policies of `user`, `guest_session` and
 * `project_participant` let the app role read every row (the services name the
 * ids they want), so those tables are narrowed here: members of the caller's
 * projects, and the people the caller's rows name. Hidden columns are never
 * selected.
 */
import {
	readColumnsOf,
	type SharedRow,
	type SharedRowModel,
	toSharedRow,
} from "@retrospend/api-contract/protection-shared-rows";
import type { db as globalDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import { resolveClaimAliases } from "~/server/services/shared-expenses/identity";
import type { ParticipantRef } from "~/server/services/shared-expenses/types";
import { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

/** The column pairs that name a person on a shared row. */
const PEOPLE: Partial<Record<SharedRowModel, [string, string][]>> = {
	SharedTransaction: [
		["paidByType", "paidById"],
		["createdByType", "createdById"],
	],
	SplitParticipant: [["participantType", "participantId"]],
	ProjectParticipant: [["participantType", "participantId"]],
	Settlement: [
		["fromParticipantType", "fromParticipantId"],
		["toParticipantType", "toParticipantId"],
	],
	Payment: [
		["payerType", "payerId"],
		["payeeType", "payeeId"],
		["recordedByType", "recordedById"],
	],
	FixRequest: [
		["requestedByType", "requestedById"],
		["askedType", "askedId"],
	],
};

/** One table's rows, by id, with only the columns that may leave. */
function read(tx: Tx, model: SharedRowModel, where: Row): Promise<Row[]> {
	const delegate = (
		tx as unknown as Record<string, { findMany(args: Row): Promise<Row[]> }>
	)[model.charAt(0).toLowerCase() + model.slice(1)];
	if (!delegate) throw new Error(`No table ${model}`);
	return delegate.findMany({
		where,
		orderBy: { id: "asc" },
		select: Object.fromEntries(readColumnsOf(model).map((c) => [c, true])),
	});
}

/** `where` for a row where one of `refs` stands in one of the column pairs. */
const names = (refs: ParticipantRef[], pairs: [string, string][]): Row[] =>
	refs.flatMap((r) =>
		pairs.map(([type, id]) => ({
			[type]: r.participantType,
			[id]: r.participantId,
		})),
	);

/** The ids of one kind of person among the rows read so far. */
function named(
	found: Partial<Record<SharedRowModel, Row[]>>,
	kind: ParticipantRef["participantType"],
): string[] {
	const ids = new Set<string>();
	for (const [model, pairs] of Object.entries(PEOPLE))
		for (const row of found[model as SharedRowModel] ?? [])
			for (const [type, id] of pairs)
				if (row[type] === kind) ids.add(row[id] as string);
	return [...ids];
}

/** What the caller paid, added or has a share of. */
const onExpense = (me: ParticipantRef[]): Row => ({
	OR: [
		...names(me, PEOPLE.SharedTransaction as [string, string][]),
		{
			splitParticipants: {
				some: { OR: names(me, [["participantType", "participantId"]]) },
			},
		},
	],
});

async function readAll(tx: Tx, userId: string) {
	const self: ParticipantRef = {
		participantType: "user",
		participantId: userId,
	};
	const { aliasesByKey } = await resolveClaimAliases(tx, [self]);
	const me = aliasesByKey.get(`user:${userId}`) ?? [self];
	const inProject = {
		OR: [
			{ createdById: userId },
			{ participants: { some: self } },
		],
	};
	const found: Partial<Record<SharedRowModel, Row[]>> = {
		Project: await read(tx, "Project", inProject),
		ProjectParticipant: await read(tx, "ProjectParticipant", {
			project: inProject,
		}),
		BillingPeriod: await read(tx, "BillingPeriod", { project: inProject }),
		SharedTransaction: await read(tx, "SharedTransaction", onExpense(me)),
		SplitParticipant: await read(tx, "SplitParticipant", {
			transaction: onExpense(me),
		}),
		Payment: await read(tx, "Payment", {
			OR: names(me, [
				["payerType", "payerId"],
				["payeeType", "payeeId"],
			]),
		}),
		Settlement: await read(tx, "Settlement", {
			OR: names(me, PEOPLE.Settlement as [string, string][]),
		}),
		FixRequest: await read(tx, "FixRequest", {}),
		ShadowProfile: await read(tx, "ShadowProfile", {}),
	};
	const projectIds = (found.Project ?? []).map((p) => p.id as string);
	found.GuestSession = await read(tx, "GuestSession", {
		OR: [
			{ id: { in: named(found, "guest") } },
			{ projectId: { in: projectIds } },
		],
	});
	// A claimed person reads as the account that claimed them (identity.ts).
	const claimedBy = (found.ShadowProfile ?? []).flatMap((s) =>
		s.claimedById ? [s.claimedById as string] : [],
	);
	found.User = await read(tx, "User", {
		id: { in: [...new Set([userId, ...named(found, "user"), ...claimedBy])] },
	});
	return found;
}

/** Whether a row holds the caller's own settings (the `own` columns). */
function isOwn(model: SharedRowModel, row: Row, userId: string): boolean {
	if (model === "User") return row.id === userId;
	return row.participantType === "user" && row.participantId === userId;
}

/** Every shared row the caller's figures read, from one database snapshot. */
export async function readSharedRows(
	db: typeof globalDb,
	userId: string,
): Promise<SharedRow[]> {
	const found = await userTransaction(
		db,
		userId,
		async (tx) => {
			await tx.$executeRaw`SET TRANSACTION READ ONLY`;
			return readAll(tx, userId);
		},
		{ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
	);
	return (Object.entries(found) as [SharedRowModel, Row[]][]).flatMap(
		([model, rows]) =>
			rows.map((row) => toSharedRow(model, row, isOwn(model, row, userId))),
	);
}
