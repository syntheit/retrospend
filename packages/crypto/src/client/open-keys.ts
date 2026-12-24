// Opening an account's keys on a device that keeps them: from what the keys
// route answers to the account key and every collection key, checked. The one
// owner of that step. A device that unlocks with a password, one that just
// signed in, and the flows that have the account key in hand for a moment
// (enable, a password change, Make new key) all end here, so the check that
// the private key belongs to the stored public key runs before any key is
// kept. Nothing here stores or sends a key.
import { fromBase64Url } from "../base64url";
import { KEY_ID_HEX_PATTERN, type RecordKey } from "../format";
import { fromHex } from "../hex";
import { unwrapKey } from "../keys";
import { type Primitives, wipe } from "../primitives";
import {
	asKeyFlowError,
	checkKeyPair,
	type FlowPorts,
	findWrap,
	type Kdf,
	KeyFlowError,
	lookupKdf,
	readKdf,
	sameKdf,
	secretBin,
} from "./flow";
import { derivePasswordUnlock, type PasswordUnlock } from "./secret";

/** What the keys route answers: the version, the kdf the proof was made for and the wraps (ak-password is the one read). */
export type OpenAnswer = {
	version: number;
	kdf: Kdf;
	passwordWrap: string;
	/** base64url: the key pair the account key must open before a new recovery key wraps it. */
	publicKey: string;
	privateKeyWrap: string;
};

/** The keys route's answer from the port, unread until now. Another shape is "unavailable". */
export function readOpenAnswer(body: unknown): OpenAnswer {
	const { version, kdf, wraps, publicKey } =
		typeof body === "object" && body !== null
			? (body as Record<string, unknown>)
			: ({} as Record<string, unknown>);
	const answerKdf = readKdf(kdf);
	if (!answerKdf || !Number.isInteger(version) || typeof publicKey !== "string")
		throw new KeyFlowError("unavailable");
	return {
		version: version as number,
		kdf: answerKdf,
		passwordWrap: findWrap(wraps, "ak-password"),
		publicKey,
		privateKeyWrap: findWrap(wraps, "private-key"),
	};
}

/** The keys a device keeps for one account. Whoever holds them wipes them (wipeAccountKeys). */
export type AccountKeys = {
	/** When the key set was made, as the server says it: it names the set. */
	createdAt: string;
	/** The set's public key, which the account key was checked against. */
	publicKey: Uint8Array;
	accountKey: Uint8Array;
	/** At least one, in the order the server answered. */
	collectionKeys: RecordKey[];
};

export function wipeAccountKeys(keys: AccountKeys): void {
	wipe(keys.accountKey);
	for (const { key } of keys.collectionKeys) wipe(key);
}

/**
 * The account's keys from the account key in hand and the keys route's answer,
 * unread until now. The account key must open the private key that belongs to
 * the stored public key, and every collection key must open under its own id:
 * a swapped or foreign wrap is refused and nothing is kept (`malformed`, or
 * `unavailable` for an answer of another shape). The account key is copied:
 * the caller still owns and wipes its own.
 */
export function openAccountKeys(
	p: Primitives,
	input: { userId: string; accountKey: Uint8Array; answer: unknown },
): AccountKeys {
	const bin = secretBin(p);
	const kept = secretBin(p);
	try {
		const { publicKey, privateKeyWrap } = readOpenAnswer(input.answer);
		const { createdAt, wraps } = input.answer as {
			createdAt?: unknown;
			wraps: { role?: unknown; targetId?: unknown; wrapped?: unknown }[];
		};
		if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt)))
			throw new KeyFlowError("unavailable");
		const publicBytes = fromBase64Url(publicKey);
		const privateBytes = fromBase64Url(privateKeyWrap);
		if (!publicBytes || !privateBytes) throw new KeyFlowError("malformed");
		checkKeyPair(p, bin, {
			userId: input.userId,
			accountKey: input.accountKey,
			privateKeyWrap: privateBytes,
			publicKey: publicBytes,
		});
		const collectionKeys = wraps
			.filter((w) => w?.role === "collection-key")
			.map(({ targetId, wrapped }): RecordKey => {
				const sealed =
					typeof wrapped === "string" ? fromBase64Url(wrapped) : null;
				if (
					typeof targetId !== "string" ||
					!KEY_ID_HEX_PATTERN.test(targetId) ||
					!sealed
				)
					throw new KeyFlowError("malformed");
				return {
					keyId: fromHex(targetId),
					key: kept.keep(
						unwrapKey(p, input.accountKey, "collection-key", targetId, sealed),
					),
				};
			});
		// Keys that can seal nothing are not a key set this device can use.
		if (collectionKeys.length === 0) throw new KeyFlowError("unavailable");
		return {
			createdAt,
			publicKey: publicBytes,
			accountKey: input.accountKey.slice(),
			collectionKeys,
		};
	} catch (error) {
		kept.wipeAll();
		throw asKeyFlowError(error);
	} finally {
		bin.wipeAll();
	}
}

/**
 * The account key out of its password wrap. The proof was made for the values
 * the password was derived with: an answer with others is a key set that
 * changed in between (`conflict`). A wrap that does not open is `malformed`.
 */
export function openPasswordWrap(
	p: Primitives,
	unlock: PasswordUnlock,
	userId: string,
	opened: OpenAnswer,
): Uint8Array {
	if (!sameKdf(opened.kdf, unlock.kdf)) throw new KeyFlowError("conflict");
	const wrap = fromBase64Url(opened.passwordWrap);
	if (!wrap) throw new KeyFlowError("malformed");
	return unwrapKey(p, unlock.wrapKey, "ak-password", userId, wrap);
}

export type OpenPorts = Pick<FlowPorts, "primitives"> & {
	/** Proves the sign-in secret to the keys route; the answer comes back unread. */
	open(body: { authKey: string }): Promise<unknown>;
};

/**
 * The account's keys for a password already derived (a sign-in that just
 * finished): no second prompt and no second Argon2id run. The caller wipes
 * `unlock`. Throws KeyFlowError.
 */
export async function openKeysWith(
	ports: OpenPorts,
	unlock: PasswordUnlock,
	userId: string,
): Promise<AccountKeys> {
	try {
		const answer = await ports.open({ authKey: unlock.secret });
		const opened = readOpenAnswer(answer);
		const p = await ports.primitives();
		const accountKey = openPasswordWrap(p, unlock, userId, opened);
		try {
			return openAccountKeys(p, { userId, accountKey, answer });
		} finally {
			p.wipe(accountKey);
		}
	} catch (error) {
		throw asKeyFlowError(error);
	}
}

/**
 * The account's keys for a typed password, on a device that is signed in (one
 * Argon2id run). Throws KeyFlowError: `wrongPassword` from the port, and
 * `downgrade` when the server says the account has no keys.
 */
export async function openKeysWithPassword(
	ports: OpenPorts & Pick<FlowPorts, "paint" | "lookup" | "lookupRoute">,
	input: { userId: string; password: string },
): Promise<AccountKeys> {
	const kdf = await lookupKdf(ports);
	if (!kdf) throw new KeyFlowError("downgrade");
	const unlock = await derivePasswordUnlock(ports, input.password, kdf);
	try {
		return await openKeysWith(ports, unlock, input.userId);
	} finally {
		unlock.wipe();
	}
}

/** A device's key holder: it owns (and wipes) what it is given. */
export type AdoptKeys = (keys: AccountKeys) => Promise<void>;

/**
 * Gives the holder the keys of a flow that has the account key in hand. Best
 * effort: the flow it rides on already did what the person asked, and a holder
 * left empty asks for the password later.
 */
export async function handOver(
	p: Primitives,
	adopt: AdoptKeys | undefined,
	input: {
		userId: string;
		accountKey: Uint8Array;
		/** The keys route's answer, asked for only when there is a holder. */
		answer: () => unknown;
	},
): Promise<void> {
	if (!adopt) return;
	try {
		const answer = await input.answer();
		await adopt(openAccountKeys(p, { ...input, answer }));
	} catch {
		// The holder stays as it was.
	}
}
