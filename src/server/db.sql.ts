/**
 * The statements a transaction needs that Prisma has no call for: the
 * row-level security settings, locks and savepoints. A phone runs the same
 * services over its own rows with db.device.ts in this file's place: every
 * `X.sql.ts` a personal route reaches has an `X.device.ts` beside it that
 * exports the same functions (src/test/device-db/twins.test.ts), so a change
 * to one is a change to both.
 */
import { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/** Runs the rest of the transaction as `userId`, under row-level security. */
export async function setRlsUser(
	tx: Pick<Tx, "$executeRaw">,
	userId: string,
): Promise<void> {
	await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true),
	                            set_config('role', 'retrospend_app', true)`;
}

/** Waits for, then holds, the lock named `key` until the transaction ends. */
export async function lockName(tx: Tx, key: string): Promise<void> {
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/**
 * Keeps the account as it is until the transaction ends: a turn-on of
 * protection that is committing is waited for, and one that comes later waits.
 * It locks this row before any other of the person's (protection/commit.ts,
 * lockUser), and the guard trigger asks for it after the row that is written, so
 * a transaction that changes rows it did not make takes it first, or the two
 * can wait for each other. Only the account the transaction runs as (setRlsUser): any
 * other row the policies hide, and that throws.
 */
export async function holdAccount(tx: Tx, userId: string): Promise<void> {
	const held = await tx.$queryRaw<unknown[]>`
		SELECT 1 FROM "user" WHERE "id" = ${userId} FOR SHARE`;
	if (held.length === 0)
		throw new Error("holdAccount: not the account the transaction runs as");
}

/**
 * Runs `work` under a savepoint. When it fails, `recover` decides: it throws
 * (the whole transaction is lost, as without a savepoint) or answers, and what
 * `work` wrote is undone and the transaction goes on.
 */
export async function inSavepoint<T>(
	tx: Tx,
	name: "category_name_index" | "category_merge_row",
	work: () => Promise<T>,
	recover: (error: unknown) => T,
): Promise<T> {
	const point = Prisma.raw(name);
	await tx.$executeRaw(Prisma.sql`SAVEPOINT ${point}`);
	try {
		const out = await work();
		await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT ${point}`);
		return out;
	} catch (error) {
		const out = recover(error);
		await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT ${point}`);
		return out;
	}
}

/** The tables whose rows a service locks. */
const LOCKABLE = {
	AssetAccount: "asset_account",
	BookPeriod: "book_period",
	BudgetBook: "budget_book",
	BudgetDraft: "budget_draft",
	Category: "category",
	Envelope: "envelope",
	EnvelopeGroup: "envelope_group",
	Expense: "expense",
	IncomeRule: "income_rule",
	PayoffPlan: "payoff_plan",
	SharedTransaction: "shared_transaction",
	UserPageSetting: "user_page_setting",
} as const;
type Lockable = keyof typeof LOCKABLE;

/** The ones whose rows name their owner in `userId`, read from the schema. */
type Owned = {
	[T in Lockable]: "userId" extends keyof Prisma.TypeMap["model"][T]["payload"]["scalars"]
		? T
		: never;
}[Lockable];

/** Columns a lock may read back. None holds sealed text. */
interface LockColumns {
	id: string;
	version: number;
	updatedAt: Date;
	balance: Prisma.Decimal;
	settings: Prisma.JsonValue;
}

/**
 * Locks rows FOR UPDATE until the transaction ends and answers their columns
 * as the lock found them, so a compare on them is a compare-and-swap: a second
 * writer waits here, then reads what the first one left. In id order, so two
 * writers over the same rows queue instead of deadlocking. A table whose rows
 * have an owner is only locked for that owner: leaving `userId` out does not
 * compile.
 */
export async function lockRows<
	T extends Lockable,
	C extends keyof LockColumns = "id",
>(
	tx: Tx,
	table: T,
	where: {
		readonly by: "id" | "bookId";
		readonly in: readonly string[];
		readonly userId?: string;
	} & (T extends Owned ? { readonly userId: string } : unknown),
	columns: readonly C[] = ["id" as C],
): Promise<Pick<LockColumns, C>[]> {
	if (where.in.length === 0) return [];
	const quoted = (word: string) => Prisma.raw(`"${word}"`);
	const own =
		where.userId === undefined
			? Prisma.empty
			: Prisma.sql`AND "userId" = ${where.userId}`;
	return tx.$queryRaw<Pick<LockColumns, C>[]>(Prisma.sql`
		SELECT ${Prisma.join(columns.map(quoted))} FROM ${quoted(LOCKABLE[table])}
		WHERE ${quoted(where.by)} = ANY(${[...where.in]}) ${own}
		ORDER BY "id" FOR UPDATE`);
}
