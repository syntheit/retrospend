/**
 * Postgres errors that mean "another transaction got there first", read the
 * one way everywhere. Codes only: messages change with the driver.
 */
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";

/** Serialization failure (REPEATABLE READ met a row committed after its snapshot) and deadlock. */
const SERIALIZATION_SQLSTATES = new Set(["40001", "40P01"]);

interface DriverCause {
	kind?: string;
	code?: string;
	originalCode?: string;
	/** Of a foreign key violation: the key's name. */
	constraint?: { index?: string };
}

const driverCause = (error: unknown): DriverCause | undefined =>
	(
		error as {
			meta?: { driverAdapterError?: { cause?: DriverCause } };
		} | null
	)?.meta?.driverAdapterError?.cause;

/**
 * The SQLSTATE of a query Postgres cancelled, from what @prisma/adapter-pg
 * carries at `meta.driverAdapterError.cause`: `originalCode` when the adapter
 * gave the error a kind of its own (40001 and 40P01 arrive as
 * `TransactionWriteConflict`), else `code`. Prisma wraps a raw query's failure
 * as P2010, so this is the only place the code is. The one reader: keystore
 * errors use it too.
 */
export function sqlstateOf(error: unknown): string | undefined {
	const cause = driverCause(error);
	return cause?.originalCode ?? cause?.code;
}

/**
 * A write or lock that lost to a concurrent transaction and may succeed when
 * run again from the start: Postgres' 40001 and 40P01, the adapter's
 * `TransactionWriteConflict` kind, or P2034, Prisma's own name for a write
 * conflict.
 */
export const isSerializationFailure = (error: unknown): boolean =>
	anyCause(
		error,
		(e) =>
			(e as { code?: string }).code === "P2034" ||
			driverCause(e)?.kind === "TransactionWriteConflict" ||
			SERIALIZATION_SQLSTATES.has(sqlstateOf(e) ?? ""),
	);

/** Whether `test` holds for the error or what it wraps: a figure, an extension or tRPC may wrap what the driver threw. */
function anyCause(error: unknown, test: (e: unknown) => boolean): boolean {
	for (let e = error, depth = 0; e && depth < 8; depth++) {
		if (test(e)) return true;
		e = (e as { cause?: unknown }).cause;
	}
	return false;
}

/** The foreign keys of a person's own category or envelope on a shared row. */
const LINK_KEYS: ReadonlySet<string> = new Set(
	Object.values(SEALED_COLUMNS).flatMap(({ table, refs }) =>
		Object.keys(refs).map((column) => `${table}_${column}_fkey`),
	),
);

/**
 * A write that lost to somebody else's and may succeed when it is sent again:
 * a serialization failure, a deadlock, or a category or an envelope that was
 * there when the write looked and is gone since, because its owner deleted it
 * or turned Advanced protection on. Every id a caller names is looked up
 * first, so that foreign key fails in a race only.
 */
export const lostRace = (error: unknown): boolean =>
	isSerializationFailure(error) ||
	anyCause(error, (e) =>
		LINK_KEYS.has(driverCause(e)?.constraint?.index ?? ""),
	);
