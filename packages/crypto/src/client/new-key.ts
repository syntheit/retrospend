// Making a new recovery key for an account that has keys, on the client. The
// account key comes out of the password wrap (the keys route the person proves
// the password to), a new recovery key is made, the account key is wrapped
// under it, and that wrap is opened again from the key's text before anything
// is returned. The old key keeps working until the server commits the new one.
// Every key made here is wiped before it returns or throws; what is left is
// text, and the key text for the person to write down.
import { fromBase64Url } from "../base64url";
import type { Primitives } from "../primitives";
import {
	asKeyFlowError,
	checkKeyPair,
	type FlowPorts,
	KeyFlowError,
	lookupKdf,
	secretBin,
} from "./flow";
import {
	type AdoptKeys,
	handOver,
	openPasswordWrap,
	readOpenAnswer,
} from "./open-keys";
import { makeRecoveryKey } from "./recovery-key";
import { derivePasswordUnlock } from "./secret";

/** What the new recovery key route takes, less the current sign-in secret. */
export type NewKeyBody = {
	wrappedRecoveryKey: string;
	recoveryAuthKey: string;
	baseVersion: number;
};

export type PreparedNewKey = {
	body: NewKeyBody;
	/** The recovery key as the person writes it down: nine groups of six. */
	recoveryKeyText: string;
};

export type NewKeyInput = {
	/** The account id: the wrap is bound to it. */
	userId: string;
	/**
	 * The account key, opened from the password wrap. The caller owns it and
	 * wipes it; this function only reads it.
	 */
	accountKey: Uint8Array;
	/**
	 * The account's private-key wrap and public key: the account key must open
	 * the one to the other before a new recovery key wraps it (a key that is
	 * wiped, another account's or swapped is `malformed` and nothing is made).
	 */
	privateKeyWrap: Uint8Array;
	publicKey: Uint8Array;
	/** The key set version the account key was read from. */
	baseVersion: number;
};

/**
 * One new recovery key for an account key in hand (the key holder's entry).
 * Throws KeyFlowError: `malformed` when what was made does not open from the
 * text the person will have.
 */
export function makeNewRecoveryKey(
	p: Primitives,
	input: NewKeyInput,
): PreparedNewKey {
	const bin = secretBin(p);
	try {
		if (!Number.isInteger(input.baseVersion))
			throw new KeyFlowError("malformed");
		checkKeyPair(p, bin, input);
		const made = makeRecoveryKey(p, bin, input);
		const body: NewKeyBody = {
			wrappedRecoveryKey: made.wrapped,
			recoveryAuthKey: made.recoveryAuthKey,
			baseVersion: input.baseVersion,
		};
		return { body, recoveryKeyText: made.recoveryKeyText };
	} catch (error) {
		throw asKeyFlowError(error);
	} finally {
		bin.wipeAll();
	}
}

export interface NewKeyPorts
	extends Pick<FlowPorts, "primitives" | "paint" | "lookup" | "lookupRoute"> {
	/**
	 * Proves the current sign-in secret to the keys route and returns the
	 * answer unread (the core reads it with readOpenAnswer). A refusal throws
	 * KeyFlowError with the code `classifyRefusal` gives.
	 */
	open(body: { authKey: string }): Promise<unknown>;
	/** The device's key holder, when it has one: it gets the keys this opens. */
	adopt?: AdoptKeys;
}

export type NewKeyPasswordInput = {
	/** The account id: the wraps are bound to it. */
	userId: string;
	/** The current password, typed. */
	password: string;
};

/** What the new recovery key route takes: the current sign-in secret and the new key's parts. */
export type NewKeyCommitBody = NewKeyBody & { currentAuthKey: string };

export type PreparedNewKeyFromPassword = {
	body: NewKeyCommitBody;
	recoveryKeyText: string;
};

/**
 * Password in, new recovery key out: derives the sign-in secret from the
 * account's kdf (one Argon2id run), opens the keys route, opens the account
 * key from the password wrap and makes the key. Throws KeyFlowError.
 */
export async function prepareNewRecoveryKey(
	ports: NewKeyPorts,
	input: NewKeyPasswordInput,
): Promise<PreparedNewKeyFromPassword> {
	try {
		const keys = await lookupKdf(ports);
		if (!keys) throw new KeyFlowError("downgrade");
		const unlock = await derivePasswordUnlock(ports, input.password, keys);
		const p = await ports.primitives();
		const bin = secretBin(p);
		try {
			const currentAuthKey = unlock.secret;
			const answer = await ports.open({ authKey: currentAuthKey });
			const opened = readOpenAnswer(answer);
			const accountKey = bin.keep(
				openPasswordWrap(p, unlock, input.userId, opened),
			);
			const privateKeyWrap = fromBase64Url(opened.privateKeyWrap);
			const publicKey = fromBase64Url(opened.publicKey);
			if (!privateKeyWrap || !publicKey) throw new KeyFlowError("malformed");
			const made = makeNewRecoveryKey(p, {
				userId: input.userId,
				accountKey,
				privateKeyWrap,
				publicKey,
				baseVersion: opened.version,
			});
			await handOver(p, ports.adopt, {
				userId: input.userId,
				accountKey,
				answer: () => answer,
			});
			return {
				body: { currentAuthKey, ...made.body },
				recoveryKeyText: made.recoveryKeyText,
			};
		} finally {
			unlock.wipe();
			bin.wipeAll();
		}
	} catch (error) {
		throw asKeyFlowError(error);
	}
}
