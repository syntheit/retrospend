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
	isMadeHere,
	type MadeSet,
	openKeysWith,
	openKeysWithPassword,
	type PasswordUnlock,
	wipeAccountKeys,
} from "@retrospend/crypto/client";
import type { CurrentKeys } from "@retrospend/device-account/keys";
import type { KeyedStore } from "@/auth/device-records";
import { paintFrames } from "@/auth/paint";
import { callWithTimeout, openPort } from "@/auth/sign-in-secret";
import { getPrimitives } from "@/crypto/native";
import { engineScope } from "@/data/engine-db/names";
import { accountScope } from "@/data/scope";
import { destroyItem } from "@/lib/secure-items";
import { secureStore } from "@/lib/secure-store";
import { serial } from "./serial";
import { type Protection, protectionState } from "./state";

export type { CurrentKeys };
export type KeyAccount = { baseUrl: string; userId: string };

/**
 * `unread`: not looked yet. `none`: this phone holds no keys for the account.
 * `unreadable`: the keystore did not answer (before the first unlock since
 * boot, for example): keys may be there, so ask again later and remove nothing.
 * `keySetChanged`: the server no longer has the key set these keys belong to
 * (it was restored from an older copy, or it lies). The keys are kept and open
 * what the phone holds; nothing new is sealed or synced with them.
 */
export type KeyStatus =
	| "unread"
	| "none"
	| "unreadable"
	| "ready"
	| "keySetChanged";

type KeysApi = Pick<RetrospendClient["protection"], "keys" | "openKeys">;

export interface KeySlotDeps {
	store: KeyedStore;
	primitives: () => Promise<Primitives>;
	/** The state owner's answer: only `unprotected` lets a server's answer cost the phone its keys. */
	protection: (account: KeyAccount) => Promise<Protection>;
	paint?: () => Promise<void>;
}

const ITEM = "retrospend.protection.keys";
const PROOF_MS = 60_000;

/** What the server says differs from the keys held: the set (another one, or none), or its keys under the same date. */
type Change = "set" | "keys";

type Held = { id: string; keys: AccountKeys; change: Change | null };

/** The keys name the set, not its date: the same keys under another date are the same set. */
function changeOf(mine: AccountKeys, theirs: AccountKeys): Change | null {
	const sameKeys =
		toHex(mine.publicKey) === toHex(theirs.publicKey) &&
		toHex(mine.accountKey) === toHex(theirs.accountKey);
	if (sameKeys) return null;
	return Date.parse(mine.createdAt) === Date.parse(theirs.createdAt)
		? "keys"
		: "set";
}

function encode({ id, keys, change }: Held): string {
	return JSON.stringify({
		v: 1,
		account: id,
		change,
		createdAt: keys.createdAt,
		publicKey: toBase64Url(keys.publicKey),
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
		const {
			v,
			account,
			change,
			createdAt,
			publicKey,
			accountKey,
			collectionKeys,
		} = JSON.parse(text) as Record<string, unknown>;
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
			change: change === "set" || change === "keys" ? change : null,
			keys: {
				createdAt,
				publicKey: keyBytes(publicKey),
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
	/** From the password last typed on this phone, for the step it was asked for. */
	private proof: { id: string; authKey: string } | null = null;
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
		if (this.held?.id === id)
			return this.held.change ? "keySetChanged" : "ready";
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
		return destroyItem(ITEM, this.deps.store).catch(() => undefined);
	}

	/** What the keystore holds; one that cannot be read now throws. */
	private async stored(): Promise<Held | null> {
		const text = await this.deps.store.getItemAsync(ITEM);
		return text === null ? null : decode(text);
	}

	load(id: string): Promise<KeyStatus> {
		return this.inTurn(async () => {
			if (this.held?.id === id) return this.status(id);
			let stored: Held | null;
			try {
				stored = await this.stored();
			} catch {
				return this.empty(id, "unreadable");
			}
			if (stored?.id !== id) {
				// Another account's keys stay for the sweep: a late background task
				// for an old account must not remove the signed-in one's.
				if (stored) wipeAccountKeys(stored.keys);
				return this.empty(id, "none");
			}
			this.forget();
			this.held = stored;
			this.tell();
			return this.status(id);
		});
	}

	/**
	 * Takes keys a flow opened. While the account is not known to be
	 * unprotected, keys of another set never replace the ones held: those may be
	 * the last copy there is (a server restored from before protection).
	 */
	adopt(account: KeyAccount, keys: AccountKeys): Promise<void> {
		const id = idOf(account);
		return this.inTurn(async () => {
			let readable = true;
			if (this.signedInAs === id && this.held?.id !== id) {
				try {
					const stored = await this.stored();
					if (stored?.id === id) {
						this.forget();
						this.held = stored;
					}
				} catch {
					readable = false;
				}
			}
			const mine = this.held?.id === id ? this.held : null;
			const change = mine && changeOf(mine.keys, keys);
			const keep = change !== null && (await this.mayBeProtected(account));
			// Asked last: the session may have ended during the waits above.
			if (this.signedInAs !== id) return wipeAccountKeys(keys);
			if (mine && keep) {
				wipeAccountKeys(keys);
				mine.change = change;
				return this.save(mine);
			}
			this.forget();
			this.held = { id, keys, change: null };
			// What cannot be read is not written over: these stay in memory.
			if (readable) await this.save(this.held, () => this.erase());
			else this.tell();
		});
	}

	/** Anything but a plain "off", so an account the phone cannot tell about keeps its keys. */
	private async mayBeProtected(account: KeyAccount): Promise<boolean> {
		return (await this.deps.protection(account)) !== "unprotected";
	}

	/** Not saved is not fatal: the keys (and what changed) hold for this run. */
	private async save(
		held: Held,
		failed: () => Promise<void> = async () => undefined,
	): Promise<void> {
		this.tell();
		await this.deps.store.setItemAsync(ITEM, encode(held)).catch(failed);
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
		this.signedInAs = idOf(account);
		try {
			const ports = { primitives: this.deps.primitives, ...openPort(api) };
			await this.adopt(
				account,
				await openKeysWith(ports, unlock, account.userId),
			);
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
		let authKey = "";
		const { open } = openPort(api);
		const keys = await openKeysWithPassword(
			{
				primitives: this.deps.primitives,
				open: (body) => {
					authKey = body.authKey;
					return open(body);
				},
				paint: this.deps.paint ?? paintFrames,
				// The server saying it has no key set is `notFound`, apart from any
				// other failure: the unlock screen acts on it.
				lookup: async () => ({
					body: await callWithTimeout((o) => api.keys(undefined, o)),
				}),
			},
			{ userId: account.userId, password },
		);
		await this.adopt(account, keys);
		this.proved(account, authKey);
	}

	/** The server just took this as the account's sign-in secret, for the password typed on this phone. */
	proved(account: KeyAccount, authKey: string): void {
		const proof = { id: idOf(account), authKey };
		this.proof = proof;
		setTimeout(() => {
			if (this.proof === proof) this.proof = null;
		}, PROOF_MS);
	}

	/**
	 * The sign-in secret of the password just typed (`unlock`), once: turning
	 * protection on or off proves it to the server. Null a minute later.
	 */
	takeProof(id: string): string | null {
		const { proof } = this;
		this.proof = null;
		return proof?.id === id ? proof.authKey : null;
	}

	/** Whether it holds keys of a set that is not `made`, the one this phone made itself. */
	holdsOthers(id: string, made: MadeSet | null): boolean {
		return this.held?.id === id && !isMadeHere(made, this.held.keys);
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
			sealKey: () => {
				const { collectionKeys } = live();
				if (mine.change) throw new Error("The key set changed");
				return collectionKeys[0] as RecordKey;
			},
			findKey: (keyId) => {
				const wanted = toHex(keyId);
				return live().collectionKeys.find((k) => toHex(k.keyId) === wanted)
					?.key;
			},
		};
	}

	/**
	 * Forgets the keys now, whatever they are, and the stored copy as soon as the
	 * steps before it are done; rejects when that copy is still there. With no
	 * account: nobody is signed in any more.
	 */
	wipe(id: string | null): Promise<void> {
		this.proof = null;
		if (id === null) this.signedInAs = null;
		const gone = () => {
			this.forget();
			if (id === null) this.tell();
			else this.empty(id, "none");
		};
		gone();
		return this.inTurn(async () => {
			// Keys a step before this one put back go too.
			gone();
			await destroyItem(ITEM, this.deps.store);
		});
	}

	/**
	 * Asks the server whether the key set these keys belong to is still the
	 * account's. When it is another one or gone, the keys are kept and marked
	 * (`keySetChanged`) unless the account is known to be unprotected: only then
	 * is nothing sealed with them, and they are wiped. The same set clears the
	 * mark, except one about the keys, which this route does not show. No
	 * answer changes nothing.
	 */
	async verify(account: KeyAccount, api: Pick<KeysApi, "keys">): Promise<void> {
		const mine = this.held;
		if (mine?.id !== idOf(account)) return;
		let createdAt: string | null;
		try {
			({ createdAt } = await callWithTimeout((o) => api.keys(undefined, o)));
		} catch (error) {
			if (asKeyFlowError(error).code !== "notFound") return;
			createdAt = null;
		}
		// A set that is gone has no date, which equals none.
		const same =
			Date.parse(createdAt ?? "") === Date.parse(mine.keys.createdAt);
		const keep = same || (await this.mayBeProtected(account));
		// Keys adopted while the server was asked are newer than its answer.
		if (this.held !== mine) return;
		if (!keep) return this.wipe(mine.id).catch(() => undefined);
		const change = same ? null : "set";
		if (mine.change === "keys" || mine.change === change) return;
		mine.change = change;
		this.tell();
		// Written now: a session that ends before the write zeroes these keys, and
		// the stored copy must still carry the mark.
		const text = encode(mine);
		await this.inTurn(async () => {
			if (this.held && this.held !== mine) return;
			await this.deps.store.setItemAsync(ITEM, text).catch(() => undefined);
		});
	}

	/**
	 * Says who is signed in (null for nobody) and removes everyone else's keys,
	 * an earlier install's among them. A keystore that cannot be read now is
	 * left as it is: it may hold this account's keys. With nobody signed in,
	 * keys whose set the server no longer has stay stored: a session the server
	 * ended must not take the last copy. A person signing out, a reinstall
	 * (`wipe`) and another account signing in remove those too.
	 */
	keepOnly(id: string | null): Promise<void> {
		const spared = this.held?.change ? this.held.id : null;
		this.signedInAs = id;
		this.dropOthers();
		return this.inTurn(async () => {
			// A read that was under way may have brought them back.
			this.dropOthers();
			let stored: Held | null;
			try {
				stored = await this.stored();
			} catch {
				return;
			}
			const keep =
				stored !== null &&
				(this.signedInAs === null
					? stored.change !== null || stored.id === spared
					: stored.id === this.signedInAs);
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
	protection: ({ baseUrl, userId }) =>
		protectionState.load(accountScope(baseUrl, userId)),
});

/** The keys of one account, over the phone's slot. */
export interface KeyHolder {
	status(): KeyStatus;
	/** Reads the stored keys once; later calls answer from memory. */
	load(): Promise<KeyStatus>;
	/** One Argon2id run, and a password try that a right one gets back. Throws KeyFlowError (`wrongPassword`, and `notFound` when the server has no key set) and keeps nothing. */
	unlock(password: string, api: KeysApi): Promise<void>;
	/** The password was proved another way, for an account without a key set (prove-password.ts). */
	proved(secret: string): void;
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
		proved: (secret) => slot.proved(account, secret),
		adopt: (keys) => slot.adopt(account, keys),
		current: () => slot.current(id),
		wipe: () => slot.wipe(id),
		subscribe: slot.subscribe,
	};
}
