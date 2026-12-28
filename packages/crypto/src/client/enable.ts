// The keys Advanced protection starts with, made on the client in two steps,
// because the recovery key does not depend on the password and the person saves
// it first. `prepareKeys` makes the account key, the account key pair, a
// collection key and the recovery key, each wrapped for what opens it, all but
// the wrap for the password. `withPassword` adds that one, with one Argon2id
// run, and gives what the enable route takes. Everything that will be sent is
// opened again before it leaves (checkOpens): a wrap that could lock the person
// out never reaches the server.
//
// Every key but two is wiped before a step returns. What is left is text, and
// the account key and the private key, which the wrap for the password and the
// read-back after saving need, and the caller wipes (`wipe`).
import { fromBase64Url, toBase64Url } from "../base64url";
import { toHex } from "../hex";
import {
	deriveMasterKey,
	generateAccountKey,
	generateCollectionKey,
	keyPairMatches,
	type SymmetricRole,
	wrapKey,
} from "../keys";
import { type Argon2Params, KEY_BYTES, SALT_BYTES } from "../primitives";
import { signInSecret } from "../sign-in-secret";
import { checkStoredKeys } from "./enable-readback";
import {
	allowedParams,
	asKeyFlowError,
	binMasterSubkeys,
	checkOpens,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	NEW_PASSWORD_PARAMS,
	secretBin,
} from "./flow";
import { type AccountKeys, openAccountKeys } from "./open-keys";
import { makeRecoveryKey } from "./recovery-key";

export type EnableWrap = {
	role: SymmetricRole;
	/** Your user id, or for a collection key the hex of its key id. */
	targetId: string;
	/** base64url */
	wrapped: string;
};

/** What the enable route takes, less the current password and two-factor code, which the caller adds. */
export type EnableBody = {
	authKey: string;
	recoveryAuthKey: string;
	kdf: Kdf;
	publicKey: string;
	wraps: EnableWrap[];
};

/** The keys with one password on them. */
export type PreparedEnable = {
	body: EnableBody;
	/**
	 * Checks what the keys route answered after the keys were saved (the
	 * answer, unread) against what was sent and the keys held here. Throws
	 * KeyFlowError("readBackFailed") on any difference.
	 */
	readBack(answer: unknown): void;
	/** The account's keys out of the same answer, for the device to keep. The caller owns and wipes them. */
	openKeys(answer: unknown): AccountKeys;
};

/** The keys before there is a password. */
export type PreparedKeys = {
	/** The recovery key as the person writes it down: nine groups of six. */
	recoveryKeyText: string;
	/**
	 * Wraps the account key for a new password, typed. Each call has a salt of its
	 * own. A body holds the live account key, so one that reached a server is
	 * never followed by another password's: enable-flow.ts sees to that.
	 */
	withPassword(password: string): Promise<PreparedEnable>;
	/** Wipes the account key and the private key. Safe to call again; nothing is wrapped or reads back after it. */
	wipe(): void;
};

export type EnableOptions = {
	/** Tests only: other parameters than NEW_PASSWORD_PARAMS, to see them refused. They still have to be an accepted strength. */
	params?: Argon2Params;
};

const text = (bytes: Uint8Array) => toBase64Url(bytes);

/**
 * `userId` is the account's: the wraps are bound to it. Throws KeyFlowError,
 * with every key it made wiped.
 */
export async function prepareKeys(
	ports: Pick<FlowPorts, "primitives" | "paint">,
	{ userId }: { userId: string },
	options: EnableOptions = {},
): Promise<PreparedKeys> {
	const params = allowedParams(options.params ?? NEW_PASSWORD_PARAMS);
	const p = await ports.primitives();
	const bin = secretBin(p);
	// What outlives this call: wiped by the caller, or by us on a throw.
	const held = secretBin(p);
	const wrapped = (
		wrappingKey: Uint8Array,
		role: SymmetricRole,
		targetId: string,
		key: Uint8Array,
	): EnableWrap => ({
		role,
		targetId,
		wrapped: text(wrapKey(p, wrappingKey, role, targetId, key)),
	});
	try {
		const accountKey = held.keep(generateAccountKey(p));
		// The recovery key, its wrap and its text, checked as they are made.
		const recovery = makeRecoveryKey(p, bin, { userId, accountKey });
		const pair = p.boxKeypair();
		held.keep(pair.privateKey);
		const collection = generateCollectionKey(p);
		bin.keep(collection.key);
		const keyIdHex = toHex(collection.keyId);

		const publicKey = text(pair.publicKey);
		const recoveryWrap: EnableWrap = {
			role: "ak-recovery",
			targetId: userId,
			wrapped: recovery.wrapped,
		};
		const privateWrap = wrapped(
			accountKey,
			"private-key",
			userId,
			pair.privateKey,
		);
		const collectionWrap = wrapped(
			accountKey,
			"collection-key",
			keyIdHex,
			collection.key,
		);

		// As text, the way it will be sent (the recovery wrap was checked above).
		const privateKey = checkOpens(p, bin, {
			wrappingKey: accountKey,
			role: "private-key",
			id: userId,
			sent: privateWrap.wrapped,
			expected: pair.privateKey,
		});
		const sentPublic = fromBase64Url(publicKey);
		if (
			!sentPublic ||
			sentPublic.length !== KEY_BYTES ||
			!keyPairMatches(p, { publicKey: sentPublic, privateKey })
		)
			throw new KeyFlowError("malformed");
		checkOpens(p, bin, {
			wrappingKey: accountKey,
			role: "collection-key",
			id: keyIdHex,
			sent: collectionWrap.wrapped,
			expected: collection.key,
		});

		let wiped = false;
		const mustBeHere = () => {
			if (wiped) throw new KeyFlowError("failed");
		};
		return {
			recoveryKeyText: recovery.recoveryKeyText,
			async withPassword(password) {
				await ports.paint?.();
				mustBeHere();
				const mine = secretBin(p);
				try {
					const salt = mine.keep(p.randomBytes(SALT_BYTES));
					const sub = binMasterSubkeys(
						p,
						mine,
						deriveMasterKey(p, password, salt, params),
					);
					const passwordWrap = wrapped(
						sub.wrapKey,
						"ak-password",
						userId,
						accountKey,
					);
					checkOpens(p, mine, {
						wrappingKey: sub.wrapKey,
						role: "ak-password",
						id: userId,
						sent: passwordWrap.wrapped,
						expected: accountKey,
					});
					const body: EnableBody = {
						authKey: signInSecret(sub.authKey),
						recoveryAuthKey: recovery.recoveryAuthKey,
						kdf: {
							salt: text(salt),
							memoryKiB: params.memoryKiB,
							passes: params.passes,
						},
						publicKey,
						wraps: [passwordWrap, recoveryWrap, privateWrap, collectionWrap],
					};
					return {
						body,
						readBack: (answer) => {
							mustBeHere();
							checkStoredKeys(
								p,
								{ userId, accountKey, privateKey: pair.privateKey, body },
								answer,
							);
						},
						openKeys: (answer) => {
							mustBeHere();
							return openAccountKeys(p, { userId, accountKey, answer });
						},
					};
				} catch (error) {
					throw asKeyFlowError(error);
				} finally {
					mine.wipeAll();
				}
			},
			wipe: () => {
				wiped = true;
				held.wipeAll();
			},
		};
	} catch (error) {
		held.wipeAll();
		throw asKeyFlowError(error);
	} finally {
		bin.wipeAll();
	}
}
