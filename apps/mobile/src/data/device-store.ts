import { sha256Hex } from "@/lib/origin-key";
import { serial } from "@/protection/serial";
import { failureKind, type SqlDriver } from "./engine-db/driver";
import {
	closeQuietly,
	type OpenDeps,
	openWithKey,
	WAIT_FOR_LOCK,
} from "./engine-db/open";
import { createKey, isKey } from "./engine-db/secrets";
import { createKvFile, fill, type KvFile, type Row } from "./kv-file";
import { accountScope } from "./scope";
import {
	AccountGone,
	type AccountStore,
	FIRST_RUN_KEY,
	type KeyValueStore,
	StoreNotReady,
} from "./store";
import { leaveOld, type MoveDeps, readOld, removeOld } from "./store-move";

// Everything this phone keeps on disk outside the device engine's copy. Each
// account (server and user id) has two SQLCipher files of its own under one
// random key in the keystore; what belongs to no account is in a small device
// file. An account leaves by its key: without it both files are unreadable for
// good, whatever state they or the disk are in, and no other account is near.
//
// The key item says one of four things. A key whose file is there: the account
// is here. LEFT: the person took it off this phone, and what is left of its
// files goes at the next start. Nothing, and no file: it was never here.
// Nothing, but a file: nobody can say. Android answers "nothing" for an item it
// fails to decrypt, so then nothing is deleted or made anew, and the account
// "cannot be opened" until its key is back or the person takes it off.

export const DEVICE_FILE = "retrospend-device.db";
export const DEVICE_KEY = "retrospend.device.key";
export const LOCK_FILE = "retrospend-store-lock.db";
/** In a key item: the person took the account off this phone. */
export const LEFT = "left";
/** Also nothing at all: what a keystore that would not delete the item was made to hold (lib/secure-items.ts). */
const hasLeft = (item: string | null) => item === LEFT || item === "";
const SESSION = "session";
const NOTE = "left:";

/** An account's names on this phone: a hash, so neither a file nor a keystore item says who it is. */
const idOf = (scope: string) => sha256Hex(scope).slice(0, 32);
export const accountKeyName = (scope: string) =>
	`retrospend.account.${idOf(scope)}`;
/** Files are named by their key too: a new key always means new files, whatever became of the old ones. */
const tagOf = (key: string) => sha256Hex(key).slice(0, 16);
export const accountFile = (
	scope: string,
	key: string,
	kind: "queue" | "cache",
) => `retrospend-${idOf(scope)}-${tagOf(key)}-${kind}.db`;
const FILE = /^retrospend-([0-9a-f]{32})-([0-9a-f]{16})-(queue|cache)\.db$/;

// The device file's user_version: MOVED once every row of the old files has
// arrived, DONE once those files are gone. An account's queue file is FILLED
// once it holds all it was made with.
const MOVED = 1;
const DONE = 2;
const FILLED = 1;
const version = (db: SqlDriver) =>
	db.all<{ user_version: number }>("PRAGMA user_version")[0]?.user_version ?? 0;
const damaged = (error: unknown) =>
	["notadb", "corrupt"].includes(failureKind(error));

/** `key`: rows of an older build were lost. `value`: a value in a durable file sits on a damaged page. */
export type StoreLoss = "key" | "value";

export interface StoreHost {
	/** Only a development build may keep its files plain when it has no cipher. */
	allowPlain: boolean;
	/** Hears that something is gone for good. */
	report(loss: StoreLoss): void;
}
export type StoreDeps = OpenDeps & Pick<MoveDeps, "listFiles">;

export interface SignedIn {
	baseUrl: string;
	meId: string;
}
/** The signed-in account with its store. */
export interface SignedInAccount extends SignedIn {
	scope: string;
	store: AccountStore;
}

export interface PhoneStore {
	/** What belongs to no account. Holds nothing that cannot be found again: damaged, it starts over. */
	device: KeyValueStore;
	/**
	 * The account's store, open; null when the account is not on this phone.
	 * Never makes one. Rejects with StoreNotReady while it cannot be opened. Ask
	 * again for every piece of work: an account that left and came back has
	 * another store.
	 */
	accountStore(scope: string): Promise<AccountStore | null>;
	/** The store `accountStore` last gave for the account, without waiting. */
	openedAccount(scope: string): AccountStore | null;
	/** Who is signed in on this phone. */
	signedInAs(): Promise<SignedIn | null>;
	/** The same with the store; null when nobody is, or the account is not here. */
	signedInAccount(): Promise<SignedInAccount | null>;
	setSignedIn(who: SignedIn | null): Promise<void>;
	/** A sign-in: the account's store, made when it is not on this phone. */
	createAccount(scope: string): Promise<AccountStore>;
	/** Takes the account off this phone. Rejects while the keystore still holds its key, or an old file its rows. */
	destroyAccount(scope: string): Promise<void>;
	/** The same before the old files were moved, for whoever they say is signed in. Rejects when data may be left. */
	leaveUnmoved(baseUrl: string): Promise<void>;
	/** The accounts whose leaving did not end. */
	leftAccounts(): Promise<string[]>;
	/** Notes that the account left, for a part that the keystore would not let go: the next start tries again. */
	noteLeft(scope: string): Promise<void>;
	/** Deletes the files of accounts that left. */
	sweepLeft(): Promise<void>;
}

type Files = { tag: string; durable: KvFile; cache: KvFile };

export function createPhoneStore(deps: StoreDeps, host: StoreHost): PhoneStore {
	const { secrets, deleteFile, log } = deps;

	/** A build with no cipher gets a plain file in development and an error anywhere else. */
	function openFile(file: string, key: string): SqlDriver {
		const db = openWithKey(deps, file, key);
		if (db !== "no-cipher") return db;
		if (!host.allowPlain) throw new Error("This build has no cipher");
		return deps.openFile(file);
	}
	/** The same for a file that can be filled again: one that is no database under this key is made again. */
	function openAgain(file: string, key: string, onRemade?: () => void) {
		const open = () => {
			const db = openFile(file, key);
			try {
				fill(db, []);
				return db;
			} catch (error) {
				closeQuietly(db);
				throw error;
			}
		};
		try {
			return open();
		} catch (error) {
			if (!damaged(error)) throw error;
			deleteFile(file);
			onRemade?.();
			return open();
		}
	}
	const old: MoveDeps = { ...deps, openKeyed: openFile };

	// ── The device file, and the move ───────────────────────────────────────

	/** A connection of this run met a damaged page: the next open makes the file again. */
	let suspect = false;
	/** The old files were moved and could not be removed. */
	let oldLeft = false;

	/** The lock, held until the answer is closed. Garbage in its file must not shut the phone: it is made again. */
	function takeLock(): SqlDriver {
		for (let again = false; ; again = true) {
			const lock = deps.openFile(LOCK_FILE);
			try {
				lock.exec(WAIT_FOR_LOCK);
				lock.exec("BEGIN IMMEDIATE");
				return lock;
			} catch (error) {
				closeQuietly(lock);
				if (again || !damaged(error)) throw error;
				deleteFile(LOCK_FILE);
			}
		}
	}

	/**
	 * Opens the device file. The first start makes it and moves the old files,
	 * one JS context at a time: two that both found no key would each make one,
	 * and the file written under the key that lost could never be read again.
	 * The keystore has no lock to offer, so an empty database is it: SQLite drops
	 * the lock when its connection closes or the app dies.
	 */
	async function openDevice(): Promise<SqlDriver> {
		const there = () => deps.listFiles().includes(DEVICE_FILE);
		const saved = await secrets.get(DEVICE_KEY);
		if (!suspect && isKey(saved) && there()) {
			try {
				const db = openFile(DEVICE_FILE, saved);
				if (version(db) === DONE) return db;
				closeQuietly(db);
			} catch (error) {
				if (!damaged(error)) throw error;
			}
		}
		const lock = takeLock();
		try {
			const had = there();
			let key = await secrets.get(DEVICE_KEY);
			let remade = had && (suspect || !isKey(key));
			if (suspect || !isKey(key)) deleteFile(DEVICE_FILE);
			if (!isKey(key)) key = await createKey(secrets, deps.random, DEVICE_KEY);
			const db = openAgain(DEVICE_FILE, key, () => {
				remade = true;
			});
			suspect = false;
			try {
				if (version(db) === 0) await moveOld(db, remade);
				if (version(db) === MOVED) {
					oldLeft = !(await removeOld(old));
					if (!oldLeft) db.exec(`PRAGMA user_version = ${DONE}`);
				}
				return db;
			} catch (error) {
				closeQuietly(db);
				throw error;
			}
		} finally {
			closeQuietly(lock);
		}
	}

	/** Whether an earlier try of the move filled the account's files. */
	async function arrived(scope: string, key: string | null): Promise<boolean> {
		if (!isKey(key)) return false;
		const file = accountFile(scope, key, "queue");
		if (!accountFiles().includes(file)) return false;
		try {
			const db = openFile(file, key);
			try {
				return version(db) === FILLED;
			} finally {
				closeQuietly(db);
			}
		} catch (error) {
			if (!damaged(error)) throw error;
			return false;
		}
	}

	/**
	 * Copies the old files' rows, all or nothing per account, and notes in one
	 * step that every one of them has arrived. `remade`: the device file was here
	 * before and is lost, so this may be the second time, and an account that
	 * left since is not brought back. Nor is this a reinstall.
	 */
	async function moveOld(db: SqlDriver, remade: boolean): Promise<void> {
		const {
			signedIn,
			accounts,
			device: rows,
		} = await readOld(old, () => host.report("key"));
		for (const { scope, durable, cache } of accounts) {
			const key = await secrets.get(accountKeyName(scope));
			if ((remade && hasLeft(key)) || (await arrived(scope, key))) continue;
			await makeAccount(scope, durable, cache);
		}
		db.transaction(() => {
			if (remade) fill(db, [[FIRST_RUN_KEY, "remade"]]);
			if (signedIn) fill(db, [[SESSION, JSON.stringify(signedIn)]]);
			fill(db, rows);
			db.exec(`PRAGMA user_version = ${MOVED}`);
		});
	}

	const device = createKvFile(openDevice, {
		log,
		onDead: () => {
			suspect = true;
		},
	});

	// ── Accounts ────────────────────────────────────────────────────────────

	const inTurn = serial();
	const opened = new Map<string, Files>();
	let reported = false;

	/** The accounts' files. A listing without the lock file, which every start leaves there, is no listing. */
	function accountFiles(): string[] {
		const names = deps.listFiles();
		if (!names.includes(LOCK_FILE))
			throw new StoreNotReady("The files cannot be listed");
		return names.filter((name) => FILE.test(name));
	}
	const filesOf = (scope: string) =>
		accountFiles()
			.filter((name) => FILE.exec(name)?.[1] === idOf(scope))
			// The queue first: it is what must not be read again.
			.sort()
			.reverse();
	/** Deletes them as far as that works; true when none is left. */
	function deleteFilesOf(scope: string): boolean {
		try {
			filesOf(scope).forEach(deleteFile);
			return filesOf(scope).length === 0;
		} catch {
			return false;
		}
	}

	/** Makes the account's files under a new key. Whatever files an older key left are nobody's from here on. */
	async function makeAccount(
		scope: string,
		durable: readonly Row[] = [],
		cache: readonly Row[] = [],
	): Promise<string> {
		const key = await createKey(secrets, deps.random, accountKeyName(scope));
		const queue = openFile(accountFile(scope, key, "queue"), key);
		try {
			queue.transaction(() => fill(queue, durable));
			const reads = openFile(accountFile(scope, key, "cache"), key);
			try {
				reads.transaction(() => fill(reads, cache));
			} finally {
				closeQuietly(reads);
			}
			queue.exec(`PRAGMA user_version = ${FILLED}`);
		} finally {
			closeQuietly(queue);
		}
		return key;
	}

	/** The tags of what the phone holds of the account now: its files' and its key's. */
	async function tagsOf(scope: string): Promise<string[]> {
		const key = await secrets.get(accountKeyName(scope)).catch(() => null);
		return [
			...filesOf(scope).map((name) => FILE.exec(name)?.[2] ?? ""),
			...(isKey(key) ? [tagOf(key)] : []),
		];
	}
	const noteLeft = async (scope: string, tags?: readonly string[]) =>
		device.set(NOTE + scope, (tags ?? (await tagsOf(scope))).join(" "));
	/** Whether a note says the account left. It speaks only of the key and the files it names: a newer one makes it void. */
	async function noted(scope: string): Promise<boolean> {
		const note = await device.get(NOTE + scope);
		if (note === null) return false;
		const known = note.split(" ");
		return (await tagsOf(scope)).every((tag) => known.includes(tag));
	}

	const keyItem = (scope: string) =>
		secrets.get(accountKeyName(scope)).catch((cause) => {
			throw new StoreNotReady("The keystore cannot be read", { cause });
		});

	/** The queue file. One whose making was cut off was never used: it holds nothing yet. */
	function openQueue(scope: string, key: string): SqlDriver {
		const db = openFile(accountFile(scope, key, "queue"), key);
		try {
			if (version(db) !== FILLED) {
				fill(db, []);
				db.exec(`PRAGMA user_version = ${FILLED}`);
			}
			return db;
		} catch (error) {
			closeQuietly(db);
			throw error;
		}
	}

	/** The key of an account that is on this phone; null when it is not. */
	async function keyOf(scope: string): Promise<string | null> {
		const key = await keyItem(scope);
		if (hasLeft(key) || (await noted(scope))) return null;
		const files = filesOf(scope);
		if (isKey(key))
			return files.includes(accountFile(scope, key, "queue")) ? key : null;
		if (files.some((name) => name.endsWith("-queue.db")))
			throw new StoreNotReady("The account's files are here without a key");
		return null;
	}

	async function open(scope: string, make: boolean): Promise<Files | null> {
		await device.ready();
		const key =
			(await keyOf(scope)) ?? (make ? await makeAccount(scope) : null);
		const tag = key && tagOf(key);
		let files = opened.get(scope);
		if (files && files.tag !== tag) {
			await forget(scope);
			files = undefined;
		}
		if (!key || !tag) return null;
		if (!files) {
			const at = async () => {
				// Never made again here: the account may have left in another JS context.
				if ((await keyOf(scope)) !== key) throw new AccountGone();
			};
			const cache = accountFile(scope, key, "cache");
			files = {
				tag,
				durable: createKvFile(() => at().then(() => openQueue(scope, key)), {
					log,
					onDamaged: () => {
						// Once a run: every later call on the key says the same.
						if (!reported) host.report("value");
						reported = true;
					},
				}),
				cache: createKvFile(() => at().then(() => openAgain(cache, key)), {
					log,
					onDead: () => deleteFile(cache),
				}),
			};
			opened.set(scope, files);
		}
		await files.durable.ready();
		await files.cache.ready();
		return files;
	}
	async function forget(scope: string): Promise<void> {
		const files = opened.get(scope);
		opened.delete(scope);
		await Promise.all([files?.durable.close(), files?.cache.close()]);
	}

	/**
	 * Destroys the account's key. LEFT is written over it, which also says why it
	 * is gone. When the keystore refuses, a note in the device file says so
	 * instead, the files go first (a full disk gets room by that) and the key is
	 * tried again, then deleted. True when LEFT is there.
	 */
	async function endKey(scope: string): Promise<boolean> {
		const name = accountKeyName(scope);
		// A folder that cannot be listed must not keep the key.
		const tags = await tagsOf(scope).catch(() => []);
		const mark = async () => {
			try {
				await secrets.set(name, LEFT);
				return hasLeft(await secrets.get(name));
			} catch {
				return false;
			}
		};
		if (await mark()) return true;
		const note = () =>
			noteLeft(scope, tags).then(
				() => true,
				() => false,
			);
		const written = await note();
		deleteFilesOf(scope);
		if (await mark()) return true;
		if (!written) await note();
		await secrets.delete(name);
		return false;
	}

	async function signedInAs(): Promise<SignedIn | null> {
		const row = await device.get(SESSION);
		return row ? (JSON.parse(row) as SignedIn) : null;
	}
	const accountStore = (scope: string) => inTurn(() => open(scope, false));
	const destroy = (scope: string) =>
		inTurn(async () => {
			await forget(scope);
			const marked = await endKey(scope);
			const none = deleteFilesOf(scope);
			if (marked || none)
				await device.delete(NOTE + scope).catch(() => undefined);
			if (!oldLeft) return;
			oldLeft = !(await removeOld(old));
			if (oldLeft) throw new Error("An old file still holds the rows");
		});

	return {
		device,
		accountStore,
		openedAccount: (scope) => opened.get(scope) ?? null,
		signedInAs,
		async signedInAccount() {
			const who = await signedInAs();
			if (!who) return null;
			const scope = accountScope(who.baseUrl, who.meId);
			const store = await accountStore(scope);
			return store && { ...who, scope, store };
		},
		async setSignedIn(who) {
			if (who) return device.set(SESSION, JSON.stringify(who));
			// Nothing to take out is no write, which a full disk would refuse.
			if ((await device.get(SESSION)) !== null) await device.delete(SESSION);
		},
		createAccount: (scope) =>
			inTurn(async () => (await open(scope, true)) as AccountStore),
		destroyAccount: destroy,
		async leaveUnmoved(baseUrl) {
			const moved = await device.ready().then(
				() => true,
				() => false,
			);
			if (!moved) {
				const lock = takeLock();
				let scope: string | null;
				try {
					scope = await leaveOld(old, baseUrl);
				} finally {
					closeQuietly(lock);
				}
				// A try of the move that was cut off may have copied the rows already.
				if (scope) await destroy(scope);
				return;
			}
			if (accountFiles().length > 0)
				throw new Error("Nobody can say whose data is here");
		},
		async leftAccounts() {
			const left: string[] = [];
			for (const key of await device.keys(NOTE)) {
				const scope = key.slice(NOTE.length);
				if (await noted(scope)) left.push(scope);
				else await device.delete(key).catch(() => undefined);
			}
			const who = await signedInAs();
			const scope = who && accountScope(who.baseUrl, who.meId);
			if (scope && !left.includes(scope) && hasLeft(await keyItem(scope)))
				left.push(scope);
			return left;
		},
		noteLeft: (scope) => noteLeft(scope),
		sweepLeft: () =>
			inTurn(async () => {
				for (const name of accountFiles()) {
					const [, id, tag] = FILE.exec(name) ?? [];
					const key = await secrets.get(`retrospend.account.${id}`);
					if (hasLeft(key) || (isKey(key) && tagOf(key) !== tag))
						deleteFile(name);
				}
			}),
	};
}
