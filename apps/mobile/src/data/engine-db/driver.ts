// The small SQL surface the phone's encrypted databases need: the device
// engine's disk copy and the key-value store. The app runs it on expo-sqlite
// (expo-driver.ts); jest runs it on node:sqlite. The engine's calls are
// synchronous: one write is one transaction, so nothing can interleave. The
// two async calls are for the key-value store, whose reads and writes must not
// hold up the screens.

export type SqlValue = string | number | null;

export interface SqlDriver {
	exec(sql: string): void;
	run(sql: string, params?: readonly SqlValue[]): void;
	/** One prepared statement, run once per parameter list. */
	runMany(sql: string, paramLists: readonly (readonly SqlValue[])[]): void;
	all<T extends object>(sql: string, params?: readonly SqlValue[]): T[];
	runAsync(sql: string, params?: readonly SqlValue[]): Promise<void>;
	allAsync<T extends object>(
		sql: string,
		params?: readonly SqlValue[],
	): Promise<T[]>;
	/** What `fn` writes commits together or not at all; a throw rolls back and rethrows. */
	transaction<T>(fn: () => T): T;
	close(): void;
}

/**
 * What a failed statement says about the file. "full" and "corrupt" end
 * persistence for the session, "notadb" means a wrong key or a foreign file.
 */
export type FailureKind = "full" | "corrupt" | "notadb" | "other";

const PRIMARY_CODES: Readonly<Record<number, FailureKind>> = {
	13: "full",
	11: "corrupt",
	26: "notadb",
};

/**
 * Sorts a thrown error by SQLite result code when the driver gives one
 * (node:sqlite does) and by the library's own message otherwise (expo-sqlite
 * passes the message through). Returns only the kind, so nothing a statement
 * carried can reach a log.
 */
export function failureKind(error: unknown): FailureKind {
	if (typeof error !== "object" || error === null) return "other";
	const { errcode, message } = error as {
		errcode?: unknown;
		message?: unknown;
	};
	if (typeof errcode === "number") {
		const kind = PRIMARY_CODES[errcode & 0xff];
		if (kind) return kind;
	}
	const text = typeof message === "string" ? message.toLowerCase() : "";
	if (text.includes("disk is full") || text.includes("sqlite_full"))
		return "full";
	if (text.includes("malformed") || text.includes("sqlite_corrupt"))
		return "corrupt";
	if (
		text.includes("not a database") ||
		text.includes("sqlite_notadb") ||
		text.includes("encrypted or is not")
	)
		return "notadb";
	return "other";
}

/** Whether the error proves that the file is damaged, or was made under another key. A lock or a disk that does not answer proves nothing. */
export const isDamage = (error: unknown): boolean =>
	["corrupt", "notadb"].includes(failureKind(error));
