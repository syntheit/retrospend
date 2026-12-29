/**
 * The commit that turns Advanced protection off (e2ee-plan-2026-12-24 part 6).
 * The phone opened every record and staged the rows (staging.ts); this checks
 * them and gets them ready (`prepare`, with no lock), then in one transaction
 * writes them into their tables, reads them back, and only when what is stored
 * prints the same digest does it delete the vault and set the state. A refusal
 * changes nothing: protection stays on.
 *
 * The rows come from a client, so they are written as the app role under
 * row-level security, and a row may name only the caller and rows sent with it
 * (own-rows.ts): a foreign key alone would accept a stranger's category.
 */
import type { TurnProtectionOff } from "@retrospend/api-contract";
import {
	recordSpec,
	SEALED_MODELS,
	type SealedModel,
} from "@retrospend/api-contract/protection-inventory";
import {
	fromWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { db } from "~/server/db";
import { sqlstateOf } from "~/server/db-contention";
import {
	TransactionTimeoutError,
	userTransaction,
	withOwnerRole,
} from "~/server/db-tx";
import { Prisma } from "~prisma";
import { createLimiter } from "../api-v1/limiter";
import { restoredNameIndexes } from "../category-name-index.service";
import { endSessions } from "../protection-keys/password-writes";
import { COMMIT_TIMEOUT_MS, lockUser, lockVault, runCommit } from "./commit";
import { digestOf } from "./digest";
import { ProtectionSwitchError, TurnOffRunningError } from "./errors";
import { insertBatches } from "./insert-batches";
import { restoreLinks, takeLinkedRows } from "./links";
import { requireOwnRows } from "./own-rows";
import {
	dropPictures,
	keepPictures,
	placePictures,
	type Uploaded,
	uploadPictures,
} from "./pictures";
import { requireReceiptFor, storeReceipt } from "./receipts";
import { delegateOf, ownerOf, readAllRecords } from "./records";
import { readStaged, requireStaged, type StagedMark } from "./staging";

type Tx = Prisma.TransactionClient;

const only = (records: readonly WireRecord[], table: string): WireRow[] =>
	records.filter((r) => r.table === table).map((r) => r.row);

/**
 * Asked when a phone sends nothing back but the settings row every account has:
 * refuses to delete a vault that holds records, since a phone that could not
 * open its vault looks like that. An account with no rows says so
 * (`nothingToRestore`).
 */
async function requireEmptyVault(tx: Tx, headId: string): Promise<void> {
	const held = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM "vault_record"
		WHERE "userId" = current_setting('app.current_user_id')
		  AND "deletedAt" IS NULL AND "id" <> ${headId} LIMIT 1`;
	if (held.length > 0) throw new ProtectionSwitchError("nothing_staged");
}

/** The ids of public rates among `ids` that still exist; the rate sync removes old ones. */
async function liveRates(
	db: Pick<Tx, "exchangeRate">,
	ids: readonly string[],
): Promise<Set<string>> {
	const live = await db.exchangeRate.findMany({
		where: { id: { in: [...ids] } },
		select: { id: true },
	});
	return new Set(live.map((r) => r.id));
}

const ratesNamed = (records: readonly WireRecord[]) =>
	only(records, "ExchangeRateFavorite").map((r) => String(r.exchangeRateId));

/** A wire row as Prisma stores it: an empty JSON column is a database null. */
function toStored(model: SealedModel | "User", row: WireRow) {
	const { columns } = recordSpec(model);
	return Object.fromEntries(
		Object.entries(fromWireRow(model, row)).map(([column, value]) => [
			column,
			value === null && columns[column]?.startsWith("Json")
				? Prisma.DbNull
				: value,
		]),
	);
}

type StoredRow = Record<string, unknown>;

/** The rows of every whole-row table as they are stored, without the category's name index. */
const storedRows = (records: readonly WireRecord[]) =>
	new Map<SealedModel, StoredRow[]>(
		SEALED_MODELS.map((model) => [
			model,
			only(records, model).map((row) => toStored(model, row)),
		]),
	);

/** The categories with their name index, which is made again (`rebuilt` in the inventory). */
async function withNameIndexes(
	tx: Tx,
	categories: readonly StoredRow[],
): Promise<StoredRow[]> {
	const indexes = await restoredNameIndexes(
		tx,
		categories.map((r) => String(r.name)),
	);
	return categories.map((row, i) => ({
		...row,
		nameIndex: indexes[i] ?? null,
	}));
}

/**
 * Writes the whole rows in the inventory's order, with the foreign keys that
 * run in circles checked at the end (20261224200000). Text is sealed at rest
 * on the way.
 */
async function insertRows(
	tx: Tx,
	rows: ReadonlyMap<SealedModel, StoredRow[]>,
): Promise<void> {
	await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
	for (const model of SEALED_MODELS) {
		const plain = rows.get(model) ?? [];
		const data =
			model === "Category" ? await withNameIndexes(tx, plain) : plain;
		for (const batch of insertBatches(data))
			await delegateOf(tx, model).createMany({ data: batch });
	}
	await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
	// The one rebuilt table: whatever changed in shared costs and rates while the
	// budget lived on the phone, its months are computed again from the start.
	const bookId = {
		in: (rows.get("BudgetBook") ?? []).map((b) => String(b.id)),
	};
	await tx.budgetDirty.deleteMany({ where: { bookId } });
	await tx.budgetDirty.createMany({
		data: bookId.in.map((id) => ({ bookId: id, fromMonth: 0 })),
	});
}

/** The rows a restore must bring back exactly: all but the links, which follow the shared rows of today, and the pictures, which are encoded again. */
const exact = (records: readonly WireRecord[]) =>
	records.filter(
		(r) => r.table === "User" || SEALED_MODELS.includes(r.table as SealedModel),
	);

/** Names the tables whose stored rows are not the ones sent. Table names only: a row must not reach a log. */
async function requireExact(
	sent: readonly WireRecord[],
	sentDigest: string,
	stored: readonly WireRecord[],
): Promise<void> {
	if (sentDigest === (await digestOf(stored))) return;
	const off: string[] = [];
	for (const model of [...SEALED_MODELS, "User" as const]) {
		const of = (rows: readonly WireRecord[]) =>
			digestOf(rows.filter((r) => r.table === model));
		if ((await of(sent)) !== (await of(stored))) off.push(model);
	}
	console.error(`[protection] rows not stored as sent: ${off.join(", ")}`);
	throw new ProtectionSwitchError("rows_invalid");
}

/** What was sent, checked and ready to write. */
interface Prepared {
	readonly mark: StagedMark;
	/** Nothing was staged but the settings row. */
	readonly onlySettings: boolean;
	/** The rows to bring back: all that were staged, but for favorites whose rate is gone. */
	readonly records: readonly WireRecord[];
	/** The digest of the ones that must be stored exactly. */
	readonly exactDigest: string;
	readonly rows: ReadonlyMap<SealedModel, StoredRow[]>;
	readonly settings: StoredRow;
	readonly pictures: Uploaded;
}

/** Reads and checks what was staged, and stores its pictures. Takes no lock: `requireStaged` asks again that nothing moved. */
async function prepare(
	userId: string,
	body: TurnProtectionOff,
): Promise<Prepared> {
	requireReceiptFor(body.head, body.receipt);
	const { records: staged, mark } = await userTransaction(
		db,
		userId,
		(tx) => readStaged(tx, userId, new Date()),
		// As many rows as may wait take longer than the usual five seconds.
		{ timeout: COMMIT_TIMEOUT_MS },
	);
	if ((await digestOf(staged)) !== body.digest)
		throw new ProtectionSwitchError("stale");
	await requireOwnRows(db, staged, userId);
	const [user] = only(staged, "User");
	if (!user) throw new ProtectionSwitchError("rows_invalid");
	const { id: _, ...settings } = toStored("User", user);
	const live = await liveRates(db, ratesNamed(staged));
	const records = staged.filter(
		(r) =>
			r.table !== "ExchangeRateFavorite" ||
			live.has(String(r.row.exchangeRateId)),
	);
	const exactDigest = await digestOf(exact(records));
	// Last: a picture is on disk only for rows that passed everything else.
	const pictures = await uploadPictures(records);
	return {
		mark,
		onlySettings: staged.every((r) => r.table === "User"),
		records,
		exactDigest,
		rows: storedRows(placePictures(records, pictures)),
		settings,
		pictures,
	};
}

/**
 * The commit's own work, under its locks.
 *
 * What it compares, since the server cannot open the vault: the vault's head
 * is the very record the phone names, by version and nonce (`lockVault`), so
 * nothing was uploaded, emptied or restored since the phone pulled; the rows staged are the ones the phone digested; and
 * the rows stored are the rows staged. That the staged rows are the vault's
 * is the phone's word alone, given with the sign-in secret. The one thing the server
 * notices is a vault with records and no row back at all (`requireEmptyVault`).
 */
async function commitOff(
	tx: Tx,
	input: { userId: string; sessionId: string; body: TurnProtectionOff },
	ready: Prepared,
): Promise<{ signedOut: number }> {
	const { userId, sessionId, body } = input;
	const { records, pictures } = ready;
	await withOwnerRole(tx, async () => {
		await lockUser(tx, userId, "ON");
		await lockVault(tx, userId, body.head);
		await takeLinkedRows(tx, records);
	});
	await requireStaged(tx, userId, new Date(), ready.mark);
	if (ready.onlySettings && !body.nothingToRestore)
		await requireEmptyVault(tx, body.head.id);
	const rates = ratesNamed(records);
	if ((await liveRates(tx, rates)).size !== new Set(rates).size)
		throw new ProtectionSwitchError("stale");
	// First, or the guard trigger refuses every row below. Nobody else sees
	// it before the commit: they wait for the user row.
	await withOwnerRole(tx, () =>
		tx.user.update({
			where: { id: userId },
			select: { id: true },
			data: { protectionState: "OFF", ...ready.settings },
		}),
	);
	await insertRows(tx, ready.rows);
	const owner = await withOwnerRole(tx, () => ownerOf(tx, userId));
	await requireExact(
		exact(records),
		ready.exactDigest,
		await readAllRecords(tx, owner, [...SEALED_MODELS, "User"]),
	);
	return withOwnerRole(tx, async () => {
		await restoreLinks(tx, records, userId);
		await keepPictures(tx, pictures);
		await tx.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${userId}`;
		await tx.protectionRestoreRow.deleteMany({ where: { userId } });
		await storeReceipt(tx, userId, body.receipt);
		// Another phone still holds records and actions for a vault that is
		// gone: it signs in again and starts from the state it finds.
		const signedOut = await endSessions(tx, userId, { keep: sessionId });
		await tx.eventLog.create({
			data: {
				eventType: "SETTINGS_UPDATED",
				userId,
				metadata: { reason: "protection_off" },
			},
		});
		return { signedOut };
	});
}

/** How long a turn-off waits for the one before it: longer than one of 50,000 rows takes. */
const TURN_WAIT_MS = 30_000;

/**
 * One at a time in this process: each holds all its rows in memory, up to
 * 1.6 GB of them at the limits. Waiting takes no lock and no connection; one
 * that waited too long is told that the server is busy, and nothing changed.
 */
const oneAtATime = createLimiter(1, {
	ms: TURN_WAIT_MS,
	error: () => new TransactionTimeoutError(),
});

/** The accounts with a turn-off running or waiting: each has one place in the line. */
const inLine = new Set<string>();

function requireNotInLine(userId: string): void {
	if (inLine.has(userId)) throw new TurnOffRunningError();
}

/** The account's place in the line, taken only for a caller who proved the sign-in secret. */
async function inOwnTurn<T>(userId: string, run: () => Promise<T>): Promise<T> {
	// Again: another may have taken it while this one's secret was checked.
	requireNotInLine(userId);
	inLine.add(userId);
	try {
		return await oneAtATime(run);
	} finally {
		inLine.delete(userId);
	}
}

export async function turnProtectionOff(input: {
	userId: string;
	sessionId: string;
	body: TurnProtectionOff;
}): Promise<{ signedOut: number }> {
	const { userId, sessionId, body } = input;
	// Before the proof: a phone asking again must cost no password try and none
	// of its commits.
	requireNotInLine(userId);
	let uploaded: Uploaded | undefined;
	try {
		return await runCommit({
			userId,
			proof: { authKey: body.authKey, sessionId },
			from: "ON",
			inTurn: (run) => inOwnTurn(userId, run),
			prepare: async () => {
				const ready = await prepare(userId, body);
				uploaded = ready.pictures;
				return ready;
			},
			work: (tx, ready) => commitOff(tx, input, ready),
		});
	} catch (error) {
		if (uploaded) await dropPictures(uploaded);
		// A row the tables refuse (a check, a taken id, a number too large, a name
		// no enum has): the phone's to mend.
		if (
			/^2[23]/.test(sqlstateOf(error) ?? "") ||
			error instanceof Prisma.PrismaClientValidationError
		)
			throw new ProtectionSwitchError("rows_invalid");
		throw error;
	}
}
