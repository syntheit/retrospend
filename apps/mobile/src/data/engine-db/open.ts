import { failureKind, type SqlDriver } from "./driver";
import { engineFileName, engineKeyName } from "./names";
import {
	addToIndex,
	createKey,
	type RandomBytes,
	readKey,
	removeFromIndex,
	type SecretStore,
} from "./secrets";

// Opening an encrypted database with a key from the keystore (openKeyed), and
// the engine's database on top of it (openEncrypted). The engine's file is
// SQLCipher ciphertext, or there is no file: every way this can go wrong ends
// in no file and a memory-only engine, never in a file written without a key.
// The key-value store (data/device-store.ts) opens through openKeyed too.

export interface OpenDeps {
	secrets: SecretStore;
	random: RandomBytes;
	/** Opens a connection to the named file, creating it when absent; throws when it cannot. */
	openFile(name: string): SqlDriver;
	/** Deletes the file and its journal files. Never throws: false when it deleted none (a missing file, or one in use). */
	deleteFile(name: string): boolean;
	/** Codes only: no row, amount, name or key may reach it. */
	log(what: string, code?: string): void;
}

/** Removes a scope's file, key and index entry. Each step runs whatever the others did. */
export async function wipeScope(
	deps: Pick<OpenDeps, "secrets" | "deleteFile">,
	scope: string,
): Promise<void> {
	deps.deleteFile(engineFileName(scope));
	// The index entry goes last: while it stays, a failed key delete is found again.
	await deps.secrets
		.delete(engineKeyName(scope))
		.then(() => removeFromIndex(deps.secrets, scope));
}

/** The first value of a row, the way SQLCipher answers `PRAGMA cipher_version`. */
function cipherVersion(driver: SqlDriver): string | null {
	const row = driver.all<Record<string, unknown>>("PRAGMA cipher_version")[0];
	const value = row ? Object.values(row)[0] : undefined;
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function closeQuietly(driver: SqlDriver) {
	try {
		driver.close();
	} catch {
		// Nothing left to do with a connection that will not close.
	}
}

/**
 * How long a statement waits for another connection to the same file: the
 * Android background tasks may run in a JS context of their own beside the
 * app. SQLite's default is not to wait at all.
 */
export const WAIT_FOR_LOCK = "PRAGMA busy_timeout = 5000";

/** Keys the connection and proves the file opens with it. Throws what the file throws. */
function unlock(driver: SqlDriver, key: string): "ready" | "no-cipher" {
	// The key is the first statement: nothing else may touch the file before it.
	driver.exec(`PRAGMA key = "x'${key}'"`);
	// A build without SQLCipher ignores the pragma and would write plaintext.
	if (cipherVersion(driver) === null) return "no-cipher";
	driver.exec(WAIT_FOR_LOCK);
	// A wrong key or a file that is not ours fails here, at the first read.
	driver.all("SELECT count(*) FROM sqlite_master");
	driver.exec("PRAGMA temp_store = MEMORY");
	return "ready";
}

/** Whether the file can be read right now and holds something no plain connection opens. */
export function holdsCiphertext(deps: OpenDeps, file: string): boolean {
	const driver = deps.openFile(file);
	try {
		driver.all("SELECT count(*) FROM sqlite_master");
		return false;
	} catch (error) {
		if (failureKind(error) !== "notadb") throw error;
		return true;
	} finally {
		closeQuietly(driver);
	}
}

/**
 * The one way to open an encrypted database: the file named `file`, with the
 * key the keystore holds under `keyName`. A file with no key, or one the key
 * does not open, can be read by nobody: it is deleted and made again under a
 * new key.
 *
 * `onKeyGone` is for a file that is the only copy of what it holds. It is
 * deleted only when the keystore answers that there is no key, and
 * `onKeyGone` hears of it first. A key that is there and does not open the
 * file throws instead, and the file stays.
 *
 * Answers "no-cipher" for a build without SQLCipher and null when even a new
 * file under a new key does not open; the caller decides what is left behind
 * then. Anything else throws, above all a keystore that cannot be
 * read right now: that does not say the key is gone, so nothing is deleted.
 */
export async function openKeyed(
	deps: OpenDeps,
	file: string,
	keyName: string,
	onKeyGone?: () => void,
): Promise<SqlDriver | "no-cipher" | null> {
	let key = await readKey(deps.secrets, keyName);
	if (key === null) {
		if (onKeyGone && holdsCiphertext(deps, file)) onKeyGone();
		deps.deleteFile(file);
		key = await createKey(deps.secrets, deps.random, keyName);
	}
	for (let attempt = 0; attempt < 2; attempt++) {
		const driver = deps.openFile(file);
		try {
			if (unlock(driver, key) === "ready") return driver;
			closeQuietly(driver);
			return "no-cipher";
		} catch (error) {
			closeQuietly(driver);
			if (onKeyGone || failureKind(error) !== "notadb") throw error;
			deps.log("database did not open with its key, starting empty");
			deps.deleteFile(file);
			key = await createKey(deps.secrets, deps.random, keyName);
		}
	}
	return null;
}

/**
 * The keyed connection for a scope, or null for a memory-only engine: no
 * secure generator, no keystore, no SQLCipher in this build, or a file that
 * cannot be opened.
 */
export async function openEncrypted(
	deps: OpenDeps,
	scope: string,
): Promise<SqlDriver | null> {
	try {
		// Listed before the key or the file exist, so a sweep finds both.
		await addToIndex(deps.secrets, scope);
		const opened = await openKeyed(
			deps,
			engineFileName(scope),
			engineKeyName(scope),
		);
		if (opened !== null && opened !== "no-cipher") return opened;
		if (opened === "no-cipher")
			deps.log("database has no cipher, running without one");
		// Leave nothing behind.
		await wipeScope(deps, scope);
		return null;
	} catch (error) {
		deps.log("database unavailable, running without one", failureKind(error));
		return null;
	}
}
