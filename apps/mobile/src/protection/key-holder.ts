// The one owner of an account's encryption keys on this phone: the account key
// and the collection keys, in memory while the app runs and in the Keychain or
// Keystore between runs, so protected records open after a restart and in the
// background without asking for the password again. Same accessibility as the
// phone's other secrets (lib/secure-store.ts: after the first unlock, this
// device only). A key kept here cannot be revoked from afar (threat-model.md
// 4.4).
//
// There is one slot for the whole phone, under a fixed name, and the account
// it belongs to is written inside: the keys of an earlier install (the
// Keychain outlives an uninstall) or of another account are always found and
// removed, with no list to keep. The app says who is signed in (`keepOnly`),
// and keys for anyone else are refused, so a flow that finishes after a
// sign-out leaves nothing behind.
//
// Hermes cannot promise that text is wiped: the item's text and what the
// keystore returns are left to the garbage collector. Every byte array is
// zeroed.
import type { RetrospendClient } from "@retrospend/api-client";
import {
	fromBase64Url,
	fromHex,
	KEY_BYTES,
	KEY_ID_HEX_PATTERN,
	type Primitives,
	type RecordKey,
	toBase64Url,
	toHex,
} from "@retrospend/crypto";
import {
	type AccountKeys,
	asKeyFlowError,
	openKeysWith,
	openKeysWithPassword,
	type PasswordUnlock,
	wipeAccountKeys,
} from "@retrospend/crypto/client";
import { paintFrames } from "@/auth/paint";
import {
	callWithTimeout,
	type KeyedStore,
	lookupPort,
	openPort,
	withTimeout,
} from "@/auth/sign-in-secret";
import { getPrimitives } from "@/crypto/native";
import { engineScope } from "@/data/engine-db/names";
import { secureStore } from "@/lib/secure-store";
import { serial } from "./serial";

export type KeyAccount = { baseUrl: string; userId: string };

/**
 * `unread`: not looked yet. `none`: this phone holds no keys for the account.
 * `unreadable`: the keystore did not answer (before the first unlock since
 * boot, for example): keys may be there, so ask again later and remove nothing.
 */
export type KeyStatus = "unread" | "none" | "unreadable" | "ready";

/**
 * The keys in use. Ask for each key when it is needed: once the holder is
 * wiped every one of these throws, so nothing is ever sealed with a zeroed key.
 */
export interface CurrentKeys {
	accountKey(): Uint8Array;
	/** The key new records are sealed with. Every device holds every key, so any one opens everywhere. */
	sealKey(): RecordKey;
	/** The key of a record's key id, in the shape `openRecord` asks for. */
	findKey(keyId: Uint8Array): Uint8Array | undefined;
}

type KeysApi = Pick<RetrospendClient["protection"], "keys" | "openKeys">;

export interface KeySlotDeps {
	store: KeyedStore;
	primitives: () => Promise<Primitives>;
	paint?: () => Promise<void>;
}

const ITEM = "retrospend.protection.keys";

type Held = { id: string; keys: AccountKeys };

function encode({ id, keys }: Held): string {
	return JSON.stringify({
		v: 1,
		account: id,
		createdAt: keys.createdAt,
		accountKey: toBase64Url(keys.accountKey),
		collectionKeys: keys.collectionKeys.map((k) => [
			toHex(k.keyId),
			toBase64Url(k.key),
		]),
	});
}

function keyBytes(text: unknown): Uint8Array {
	const bytes = typeof text === "string" ? fromBase64Url(text) : null;
	if (bytes?.length !== KEY_BYTES) throw new Error("not a key");
	return bytes;
}

/** The slot's text read back, or null for anything this build did not write. */
function decode(text: string): Held | null {
	try {
		const { v, account, createdAt, accountKey, collectionKeys } = JSON.parse(
			text,
		) as Record<string, unknown>;
		if (
			v !== 1 ||
			typeof account !== "string" ||
			typeof createdAt !== "string" ||
			!Array.isArray(collectionKeys) ||
			collectionKeys.length === 0
		)
			return null;
		return {
			id: account,
			keys: {
				createdAt,
				accountKey: keyBytes(accountKey),
				collectionKeys: collectionKeys.map(([keyId, key]) => {
					if (!KEY_ID_HEX_PATTERN.test(keyId)) throw new Error("not a key id");
					return { keyId: fromHex(keyId), key: keyBytes(key) };
				}),
			},
		};
	} catch {
		return null;
	}
}

/** The phone's one slot of keys. The app uses `keySlot`; a test makes its own. */
export class KeySlot {
	private held: Held | null = null;
	/** What the last look found when it found no keys. */
	private seen: { id: string; status: "none" | "unreadable" } | null = null;
	/** The account the app is signed in as; keys for any other are refused. */
	private signedInAs: string | null = null;
	private readonly listeners = new Set<() => void>();
	private readonly inTurn = serial();
	private readonly deps: KeySlotDeps;

	constructor(deps: KeySlotDeps) {
		this.deps = deps;
	}

	subscribe = (tell: () => void): (() => void) => {
		this.listeners.add(tell);
		return () => {
			this.listeners.delete(tell);
		};
	};

	status(id: string): KeyStatus {
		if (this.held?.id === id) return "ready";
		return this.seen?.id === id ? this.seen.status : "unread";
	}

	private tell(): void {
		for (const listener of [...this.listeners]) listener();
	}

	private empty(id: string, status: "none" | "unreadable"): KeyStatus {
		this.seen = { id, status };
		this.tell();
		return status;
	}

	private forget(): void {
		if (this.held) wipeAccountKeys(this.held.keys);
		this.held = null;
	}

	private dropOthers(): void {
		if (!this.held || this.held.id === this.signedInAs) return;
		this.forget();
		this.tell();
	}

	/** A delete that fails is made again by the next sweep. */
	private erase(): Promise<void> {
		return this.deps.store.deleteItemAsync(ITEM).catch(() => undefined);
	}

	load(id: string): Promise<KeyStatus> {
		return this.inTurn(async () => {
			if (this.held?.id === id) return "ready";
			let text: string | null;
			try {
				text = await this.deps.store.getItemAsync(ITEM);
			} catch {
				return this.empty(id, "unreadable");
			}
			const stored = text === null ? null : decode(text);
			if (stored?.id !== id) {
				// Another account's keys stay for the sweep: a late background task
				// for an old account must not remove the signed-in one's.
				if (stored) wipeAccountKeys(stored.keys);
				return this.empty(id, "none");
			}
			this.forget();
			this.held = stored;
			this.tell();
			return "ready";
		});
	}

	adopt(id: string, keys: AccountKeys): Promise<void> {
		return this.inTurn(async () => {
			if (this.signedInAs !== id) return wipeAccountKeys(keys);
			this.forget();
			this.held = { id, keys };
			try {
				await this.deps.store.setItemAsync(ITEM, encode(this.held));
			} catch {
				// Kept in memory only: the next start asks for the password. What an
				// earlier key set left there must not be read as this one.
				await this.erase();
			}
			this.tell();
		});
	}

	/**
	 * The keys of a sign-in that just finished, from the derivation it already
	 * made. Best effort: without them the unlock screen asks. Wipes `unlock`.
	 */
	async openAtSignIn(
		account: KeyAccount,
		unlock: PasswordUnlock,
		api: KeysApi,
	): Promise<void> {
		const id = idOf(account);
		this.signedInAs = id;
		try {
			const ports = { primitives: this.deps.primitives, ...openPort(api) };
			await this.adopt(id, await openKeysWith(ports, unlock, account.userId));
		} catch {
			// The sign-in stands.
		} finally {
			unlock.wipe();
		}
	}

	async unlock(
		account: KeyAccount,
		password: string,
		api: KeysApi,
	): Promise<void> {
		const keys = await openKeysWithPassword(
			{
				primitives: this.deps.primitives,
				...openPort(api),
				paint: this.deps.paint ?? paintFrames,
				lookup: lookupPort({
					route: "keys",
					ask: () => withTimeout((o) => api.keys(undefined, o)),
				}),
				lookupRoute: "keys",
			},
			{ userId: account.userId, password },
		);
		await this.adopt(idOf(account), keys);
	}

	current(id: string): CurrentKeys | null {
		const mine = this.held;
		if (mine?.id !== id) return null;
		const live = () => {
			if (this.held !== mine) throw new Error("The keys were wiped");
			return mine.keys;
		};
		return {
			accountKey: () => live().accountKey,
			sealKey: () => live().collectionKeys[0] as RecordKey,
			findKey: (keyId) => {
				const wanted = toHex(keyId);
				return live().collectionKeys.find((k) => toHex(k.keyId) === wanted)
					?.key;
			},
		};
	}

	/** Forgets the keys now, and the stored copy as soon as the steps before it are done. */
	wipe(id: string): Promise<void> {
		this.forget();
		this.empty(id, "none");
		return this.inTurn(async () => {
			// Keys a step before this one put back go too.
			this.forget();
			await this.erase();
			this.empty(id, "none");
		});
	}

	/**
	 * Asks the server whether the key set these keys belong to is still the
	 * account's, and wipes them when it changed or is gone. No answer changes
	 * nothing.
	 */
	async verify(id: string, api: Pick<KeysApi, "keys">): Promise<void> {
		const mine = this.held;
		if (mine?.id !== id) return;
		let createdAt: string | null;
		try {
			({ createdAt } = await callWithTimeout((o) => api.keys(undefined, o)));
		} catch (error) {
			if (asKeyFlowError(error).code !== "notFound") return;
			createdAt = null;
		}
		// Keys adopted while the server was asked are newer than its answer.
		if (this.held !== mine) return;
		// A set that is gone has no date, which equals none.
		if (Date.parse(createdAt ?? "") !== Date.parse(mine.keys.createdAt))
			await this.wipe(id);
	}

	/**
	 * Says who is signed in (null for nobody) and removes everyone else's keys,
	 * an earlier install's among them. A keystore that cannot be read now is
	 * left as it is: it may hold this account's keys.
	 */
	keepOnly(id: string | null): Promise<void> {
		this.signedInAs = id;
		this.dropOthers();
		return this.inTurn(async () => {
			// A read that was under way may have brought them back.
			this.dropOthers();
			let text: string | null;
			try {
				text = await this.deps.store.getItemAsync(ITEM);
			} catch {
				return;
			}
			if (text === null) return;
			const stored = decode(text);
			const keep = stored !== null && stored.id === this.signedInAs;
			if (stored) wipeAccountKeys(stored.keys);
			if (!keep) await this.erase();
		});
	}
}

/** The account as the slot names it: a hash, so the item says nothing about who it is. */
export const idOf = (account: KeyAccount): string =>
	engineScope(account.baseUrl, account.userId);

export const keySlot = new KeySlot({
	store: secureStore,
	primitives: getPrimitives,
});

/** The keys of one account, over the phone's slot. */
export interface KeyHolder {
	status(): KeyStatus;
	/** Reads the stored keys once; later calls answer from memory. */
	load(): Promise<KeyStatus>;
	/** One Argon2id run and one counted try. Throws KeyFlowError (`wrongPassword` among others) and keeps nothing. */
	unlock(password: string, api: KeysApi): Promise<void>;
	/** Takes keys a flow opened (`openAccountKeys`) and owns them from then on. */
	adopt(keys: AccountKeys): Promise<void>;
	current(): CurrentKeys | null;
	wipe(): Promise<void>;
	subscribe(tell: () => void): () => void;
}

export function keyHolderFor(
	account: KeyAccount,
	slot: KeySlot = keySlot,
): KeyHolder {
	const id = idOf(account);
	return {
		status: () => slot.status(id),
		load: () => slot.load(id),
		unlock: (password, api) => slot.unlock(account, password, api),
		adopt: (keys) => slot.adopt(id, keys),
		current: () => slot.current(id),
		wipe: () => slot.wipe(id),
		subscribe: slot.subscribe,
	};
}
