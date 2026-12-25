import { sha256Hex } from "@/lib/origin-key";
import { serial } from "@/protection/serial";
import { failureKind, isDamage, type SqlDriver } from "./engine-db/driver";
import {
	closeQuietly,
	type OpenDeps,
	openWithKey,
	WAIT_FOR_LOCK,
} from "./engine-db/open";
import { createKey, isKey } from "./engine-db/secrets";
import { createKvFile, fill, type KvFile, type Row, readRows } from "./kv-file";
import { accountScope } from "./scope";
import {
	AccountGone,
	type AccountStore,
	FIRST_RUN_KEY,
	type KeyValueStore,
	StoreNotReady,
} from "./store";
import {
	dropOld,
	type MoveDeps,
	mergeQueue,
	type OldAccount,
	OldFileShut,
	type OldStore,
	PLAIN_FILE,
	readOld,
} from "./store-move";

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
// "cannot be opened" until its key is back or the person takes it off. A phone
// restored from a backup is the one way out of that: it has the files and will
// never have the key. Where the keystore's "nothing" means just that (iOS), a
// sign-in the server accepted sets them aside, never deletes them, and starts
// the account anew. They stay until the person takes the account off.

export const DEVICE_FILE = "retrospend-device.db";
export const DEVICE_KEY = "retrospend.device.key";
export const LOCK_FILE = "retrospend-store-lock.db";
/** In a key item: the person took the account off this phone. */
export const LEFT = "left";
/** Also nothing at all: what a keystore that would not delete the item was made to hold (lib/secure-items.ts). */
const hasLeft = (item: string | null) => item === LEFT || item === "";
const SESSION = "session";
const NOTE = "left:";
/** In the device file until the person was told: the account's files were set aside, and what was unsent in them could not be opened. */
export const asideNote = (scope: string) => `aside:${scope}`;

/** An account's names on this phone: a hash, so neither a file nor a keystore item says who it is. */
const idOf = (scope: string) => sha256Hex(scope).slice(0, 32);
const ITEM = "retrospend.account.";
export const accountKeyName = (scope: string) => ITEM + idOf(scope);
/** Files are named by their key too: a new key always means new files, whatever became of the old ones. */
const tagOf = (key: string) => sha256Hex(key).slice(0, 16);
export const accountFile = (
	scope: string,
	key: string,
	kind: "queue" | "cache",
) => `retrospend-${idOf(scope)}-${tagOf(key)}-${kind}.db`;
const FILE = /^retrospend-([0-9a-f]{32})-([0-9a-f]{16})-(queue|cache)\.db$/;
/** Before the name of a file that was set aside. */
const ASIDE = "aside-";

/** What the old file held when it was taken in and could not be emptied, and the accounts whose rows still wait in it: of the same text only those are taken in. */
const TAKEN = "old:taken";
type Taken = { text: string; waiting: string[] };
const markIn = (db: SqlDriver) =>
	db.all<{ value: string }>("SELECT value FROM storage WHERE key = ?", [
		TAKEN,
	])[0]?.value;
/** The mark as it was written; null for none, or one that cannot be read: then nothing counts as taken in. */
function takenOf(mark: string | null | undefined): Taken | null {
	try {
		const { text, waiting } = JSON.parse(mark ?? "null") ?? {};
		return typeof text === "string" && Array.isArray(waiting)
			? { text, waiting }
			: null;
	} catch {
		return null;
	}
}
// A file's user_version once it holds all it was made with: the device file
// from the end of the first move, an account's queue from the end of its making.
const FILLED = 1;
const version = (db: SqlDriver) =>
	db.all<{ user_version: number }>("PRAGMA user_version")[0]?.user_version ?? 0;

/** `key`: rows of an older build were lost. `value`: a value in a durable file sits on a damaged page. */
export type StoreLoss = "key" | "value";

export interface StoreHost {
	/** Only a development build may keep its files plain when it has no cipher. */
	allowPlain: boolean;
	/** Whether a keystore that answers "nothing" has no such item. Not on Android, which says it of an item it fails to decrypt too. */
	missingIsGone: boolean;
	/** Hears that something is gone for good. */
	report(loss: StoreLoss): void;
}
export type StoreDeps = OpenDeps &
	MoveDeps & {
		/** Renames the file with its journal files. Throws when it did not. */
		renameFile(name: string, to: string): void;
	};

export interface SignedIn {
	baseUrl: string;
	meId: string;
	/** Which token the server said is this account's (token-store.ts tokenTag). Left out: an older build said who it is. */
	token?: string;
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
	/**
	 * The account's store, made when it is not on this phone. `accepted`: the
	 * server has just taken this person's sign-in. Only then are files whose key
	 * is gone set aside, with a note for the person (`asideNote`).
	 */
	createAccount(scope: string, accepted?: boolean): Promise<AccountStore>;
	/**
	 * Takes the account off this phone. Rejects while the keystore still holds
	 * its key, or the old file its rows. `may` is asked in the same step, over the
	 * durable store as it is then: false when it says no or cannot be asked, and
	 * nothing has happened.
	 */
	destroyAccount(
		scope: string,
		may?: (durable: KeyValueStore) => Promise<boolean>,
	): Promise<boolean>;
	/** The same before the old files were moved, for whoever they say is signed in. Rejects when data may be left. */
	leaveUnmoved(baseUrl: string): Promise<void>;
	/** The accounts whose leaving did not end. */
	leftAccounts(): Promise<string[]>;
	/** Whether files of the account were set aside: what was unsent in them nobody can count. */
	hasAside(scope: string): boolean;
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
	function openAgain(
		file: string,
		key: string,
		onRemade?: () => void,
		look?: (db: SqlDriver) => void,
	) {
		const open = () => {
			const db = openFile(file, key);
			try {
				fill(db, []);
				look?.(db);
				return db;
			} catch (error) {
				closeQuietly(db);
				throw error;
			}
		};
		try {
			return open();
		} catch (error) {
			if (!isDamage(error)) throw error;
			deleteFile(file);
			onRemade?.();
			return open();
		}
	}

	// ── The device file, and the move ───────────────────────────────────────

	/** The device file is damaged: the next open makes it again. */
	let suspect = false;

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
				if (again || !isDamage(error)) throw error;
				deleteFile(LOCK_FILE);
			}
		}
	}

	/**
	 * Opens the device file. The first start makes it, and a start that finds the
	 * old plain file takes that in, one JS context at a time: two that both found
	 * no key would each make one, and the file written under the key that lost
	 * could never be read again. The keystore has no lock to offer, so an empty
	 * database is it: SQLite drops the lock when its connection closes or the app
	 * dies.
	 */
	async function openDevice(): Promise<SqlDriver> {
		const names = deps.listFiles();
		let key = await secrets.get(DEVICE_KEY);
		const plain = names.includes(PLAIN_FILE) || !names.includes(LOCK_FILE);
		if (!suspect && !plain && isKey(key) && names.includes(DEVICE_FILE)) {
			try {
				const db = openFile(DEVICE_FILE, key);
				if (version(db) === FILLED) return db;
				closeQuietly(db);
			} catch (error) {
				if (!isDamage(error)) throw error;
			}
		}
		const lock = takeLock();
		try {
			// Another context may have made it while this one waited.
			if (!isKey(key)) key = await secrets.get(DEVICE_KEY);
			let remade =
				(suspect || !isKey(key)) && deps.listFiles().includes(DEVICE_FILE);
			if (remade) deleteFile(DEVICE_FILE);
			if (!isKey(key)) key = await createKey(secrets, deps.random, DEVICE_KEY);
			const db = openAgain(
				DEVICE_FILE,
				key,
				() => {
					remade = true;
				},
				// The one row the step below needs: damaged, it must not keep the phone shut.
				markIn,
			);
			suspect = false;
			try {
				await takeOldIn(db, remade);
				return db;
			} catch (error) {
				closeQuietly(db);
				throw error;
			}
		} finally {
			closeQuietly(lock);
		}
	}

	/**
	 * Takes the old file's rows in, when an earlier build has left any. The first
	 * time each account's files are made from them, all or nothing; a try that was
	 * cut off starts over, for no one has used what it made. Later the earlier
	 * build has run on a phone that was moved already: its rows join what is here.
	 * An account that cannot be opened now leaves its rows in the old file until
	 * it can, or the person takes it off. `remade`: the device file was here
	 * before and is lost. Then this may be the second time, so an account that
	 * left since is not brought back; nor is this a reinstall.
	 */
	async function takeOldIn(db: SqlDriver, remade: boolean): Promise<void> {
		const first = version(db) !== FILLED && !remade;
		const old = readOld(deps, FIRST_RUN_KEY, () => host.report("key"));
		const mark = old && markIn(db);
		const taken = takenOf(mark);
		// Only against a mark: hashing a long queue takes seconds.
		const same = old && taken && taken.text === sha256Hex(old.text());
		const news = same ? null : old;
		const due = (old?.accounts ?? []).filter(
			({ scope }) => !same || taken?.waiting.includes(scope),
		);
		const waiting: OldAccount[] = [];
		for (const account of due) {
			const { scope, durable, cache } = account;
			const item = await secrets.get(accountKeyName(scope));
			if ((remade || same) && hasLeft(item)) continue;
			const queues = first ? [] : queuesOf(scope);
			if (isKey(item) && queues.includes(accountFile(scope, item, "queue")))
				joinAccount(scope, item, account);
			else if (!isKey(item) && !hasLeft(item) && queues.length > 0)
				waiting.push(account);
			else await makeAccount(scope, durable, cache);
		}
		db.transaction(() => {
			if (remade) fill(db, [[FIRST_RUN_KEY, "remade"]]);
			if (news) fill(db, news.device);
			if (news?.ran) {
				db.run("DELETE FROM storage WHERE key = ?", [SESSION]);
				if (news.signedIn) fill(db, [[SESSION, JSON.stringify(news.signedIn)]]);
			}
			db.exec(`PRAGMA user_version = ${FILLED}`);
		});
		if (!old) return;
		try {
			dropOld(deps, new Set(waiting.flatMap(({ keys }) => keys)));
		} catch (error) {
			log("the old store was not emptied", failureKind(error));
			// Only now: the text is long.
			const text = sha256Hex(old.text());
			const scopes = waiting.map(({ scope }) => scope);
			fill(db, [[TAKEN, JSON.stringify({ text, waiting: scopes })]]);
			return;
		}
		// The file is another one now. A mark that stays is not believed either: its text is compared.
		if (mark)
			try {
				db.run("DELETE FROM storage WHERE key = ?", [TAKEN]);
			} catch (error) {
				log("an old mark stays", failureKind(error));
			}
	}

	/** The rows of an older build join an account that is here. */
	function joinAccount(
		scope: string,
		key: string,
		{ durable, cache }: { durable: readonly Row[]; cache: readonly Row[] },
	): void {
		const changes = mergeQueue(
			scope,
			readRows(() => openQueue(scope, key)),
			durable,
		);
		const queue = openQueue(scope, key);
		try {
			queue.transaction(() => {
				for (const [at, value] of changes)
					if (value === null)
						queue.run("DELETE FROM storage WHERE key = ?", [at]);
				fill(
					queue,
					changes.filter(([, value]) => value !== null),
				);
			});
		} finally {
			closeQuietly(queue);
		}
		const reads = openAgain(accountFile(scope, key, "cache"), key);
		try {
			reads.transaction(() => fill(reads, cache));
		} finally {
			closeQuietly(reads);
		}
	}

	const device = createKvFile(openDevice, {
		log,
		restart: () => {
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
	const queuesOf = (scope: string) =>
		filesOf(scope).filter((name) => name.endsWith("-queue.db"));
	const filesOf = (scope: string) =>
		accountFiles()
			.filter((name) => FILE.exec(name)?.[1] === idOf(scope))
			// The queue first: it is what must not be read again.
			.sort()
			.reverse();
	const asideFiles = () =>
		deps.listFiles().filter((name) => name.startsWith(ASIDE));
	/** The account an aside file was of. */
	const asideId = (name: string) => FILE.exec(name.slice(ASIDE.length))?.[1];
	const asideOf = (scope: string) =>
		asideFiles().filter((name) => asideId(name) === idOf(scope));
	/** Deletes them, and those set aside, as far as that works; true when none is left. */
	function deleteFilesOf(scope: string): boolean {
		const all = () => [...filesOf(scope), ...asideOf(scope)];
		try {
			all().forEach(deleteFile);
			return all().length === 0;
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
		known.set(idOf(scope), key);
		return key;
	}

	/** The keys this run has read or made, by account. */
	const known = new Map<string, string>();
	/**
	 * An account's key item. It is read from the keystore once, for as long as its
	 * queue file is the account's only one: the files are named by their key, so
	 * a key that another JS context destroyed or replaced shows in the folder.
	 */
	async function keyItem(id: string): Promise<string | null> {
		const have = known.get(id);
		if (have) {
			const queues = accountFiles().filter(
				(name) => FILE.exec(name)?.[1] === id && name.endsWith("-queue.db"),
			);
			if (
				queues.length === 1 &&
				FILE.exec(queues[0] ?? "")?.[2] === tagOf(have)
			)
				return have;
		}
		return freshItem(id);
	}
	async function freshItem(id: string): Promise<string | null> {
		known.delete(id);
		const item = await secrets.get(ITEM + id).catch((cause) => {
			throw new StoreNotReady("The keystore cannot be read", { cause });
		});
		if (isKey(item)) known.set(id, item);
		return item;
	}

	/** The tags of what the phone holds of the account now: its files' and its key's. */
	async function tagsOf(scope: string): Promise<string[]> {
		const key = await keyItem(idOf(scope)).catch(() => null);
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
	async function keyOf(
		scope: string,
		read: (id: string) => Promise<string | null> = keyItem,
	): Promise<string | null> {
		const key = await read(idOf(scope));
		if (hasLeft(key) || (await noted(scope))) return null;
		const queues = queuesOf(scope);
		if (isKey(key))
			return queues.includes(accountFile(scope, key, "queue")) ? key : null;
		if (queues.length > 0)
			throw new StoreNotReady("The account's files are here without a key");
		return null;
	}

	/**
	 * Files whose key is gone get names no account looks at. The queue goes last:
	 * while it is there the account does not open, and the next sign-in goes on.
	 */
	async function setAside(scope: string): Promise<void> {
		await device.ready();
		if (!host.missingIsGone || queuesOf(scope).length === 0) return;
		if ((await keyItem(idOf(scope))) !== null || (await noted(scope))) return;
		await device.set(asideNote(scope), "1");
		for (const name of filesOf(scope).reverse())
			deps.renameFile(name, `${ASIDE}${name}`);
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
			/** Opens now, and later only while the account is still here: it may have left in another JS context, and nothing is made for it again. */
			const again = (work: () => SqlDriver) => {
				let first = true;
				return async () => {
					if (!first && (await keyOf(scope, freshItem)) !== key)
						throw new AccountGone();
					first = false;
					return work();
				};
			};
			const cache = accountFile(scope, key, "cache");
			files = {
				tag,
				durable: createKvFile(
					again(() => openQueue(scope, key)),
					{
						log,
						onDamaged: () => {
							// Once a run: every later call on the key says the same.
							if (!reported) host.report("value");
							reported = true;
						},
					},
				),
				cache: createKvFile(
					again(() => openAgain(cache, key)),
					{
						log,
						restart: () => deleteFile(cache),
					},
				),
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
		await files?.durable.close();
		await files?.cache.close();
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
		known.delete(idOf(scope));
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
	/** Whether the person may lose what the account holds now. From a yes on, nothing more is written to it. */
	async function mayGo(
		scope: string,
		may: (durable: KeyValueStore) => Promise<boolean>,
	): Promise<boolean> {
		try {
			const files = await open(scope, false);
			return !files || (await files.durable.close(may));
		} catch {
			return false;
		}
	}
	const destroy: PhoneStore["destroyAccount"] = (scope, may) =>
		inTurn(async () => {
			if (may && !(await mayGo(scope, may))) return false;
			await forget(scope);
			const marked = await endKey(scope);
			const none = deleteFilesOf(scope);
			if (marked || none)
				await device.delete(NOTE + scope).catch(() => undefined);
			await device.delete(asideNote(scope)).catch(() => undefined);
			const taken = await waitsNoMore(scope);
			dropOldOf(
				({ accounts }) => accounts.find((a) => a.scope === scope),
				taken,
			);
			return true;
		});
	/** Takes an account that leaves out of the old file's mark, and answers the mark without it. */
	async function waitsNoMore(scope: string): Promise<Taken | null> {
		const taken = takenOf(await device.get(TAKEN).catch(() => null));
		if (!taken) return null;
		const waiting = taken.waiting.filter((other) => other !== scope);
		const left = { ...taken, waiting };
		await device.set(TAKEN, JSON.stringify(left)).catch(() => undefined);
		return left;
	}
	/**
	 * Takes one account's rows out of the old file, if it is there. Throws while
	 * they are in it. When `taken` is about the very text the file has now, the
	 * rows that were taken in go with them, and only those of who waits stay. Of
	 * any other text nobody knows that, so everyone else's stay.
	 */
	function dropOldOf(
		whose: (old: OldStore) => OldAccount | undefined,
		taken: Taken | null = null,
	) {
		const old = readOld(deps, FIRST_RUN_KEY);
		if (!old) return undefined;
		const account = whose(old);
		const waiting =
			taken && taken.text === sha256Hex(old.text()) ? taken.waiting : null;
		const keep = [
			...(waiting ? [] : old.device.map(([key]) => key)),
			...old.accounts.flatMap((a) =>
				a === account || waiting?.includes(a.scope) === false ? [] : a.keys,
			),
		];
		dropOld(deps, new Set(keep));
		return account;
	}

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
		createAccount: (scope, accepted = false) =>
			inTurn(async () => {
				if (accepted) await setAside(scope);
				return (await open(scope, true)) as AccountStore;
			}),
		destroyAccount: destroy,
		hasAside: (scope) => asideOf(scope).length > 0,
		async leaveUnmoved(baseUrl) {
			const moved = await device.ready().then(
				() => true,
				() => false,
			);
			if (!moved) {
				const lock = takeLock();
				let account: OldAccount | undefined;
				try {
					account = dropOldOf(({ signedIn, accounts }) => {
						const who = signedIn?.baseUrl === baseUrl && signedIn;
						if (!who) throw new Error("Whose rows is not known");
						const scope = accountScope(baseUrl, who.meId);
						return accounts.find((a) => a.scope === scope);
					});
				} catch (error) {
					// It opens for nobody, so with the person's yes it goes whole.
					if (!(error instanceof OldFileShut)) throw error;
					deleteFile(PLAIN_FILE);
					if (deps.listFiles().includes(PLAIN_FILE)) throw error;
					return;
				} finally {
					closeQuietly(lock);
				}
				if (!account) throw new Error("Nobody can say whose data is here");
				// A try of the move that was cut off may have copied the rows already.
				await destroy(account.scope);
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
			if (scope && !left.includes(scope) && hasLeft(await keyItem(idOf(scope))))
				left.push(scope);
			return left;
		},
		noteLeft: (scope) => noteLeft(scope),
		sweepLeft: () =>
			inTurn(async () => {
				for (const name of accountFiles()) {
					const [, id = "", tag] = FILE.exec(name) ?? [];
					const key = await keyItem(id);
					if (hasLeft(key) || (isKey(key) && tagOf(key) !== tag))
						deleteFile(name);
				}
				for (const name of asideFiles())
					if (hasLeft(await keyItem(asideId(name) ?? ""))) deleteFile(name);
			}),
	};
}
