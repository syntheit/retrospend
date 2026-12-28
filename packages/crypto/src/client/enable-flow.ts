// The enable sheet's two callbacks (makeKeys and save), over ports. Only the
// phone app uses them: a web page comes from the server, which must not see the
// keys being made (threat-model.md section 9). The adapter supplies how to ask
// its server, where its records live and how to sign in again; this makes the
// keys, keeps each draft's secrets out of the sheet, sends them, reads them back and
// words every failure as an EnableFailure. Nothing here touches the network or
// storage.
//
// What `save` may do again. A send whose answer never came (`unavailable`), that failed on the
// server (a 5xx), or that was refused as a conflict or a reused key after an
// earlier send of the same draft, may
// have committed, so it is never sent again as it was: the keys are read back
// first. Keys that match are the success; no keys at all mean nothing was
// stored and a new send (a new Idempotency-Key) is allowed; anything else is
// final. A read-back that could not be made is not an answer: saving again
// makes it again and sends nothing.
//
// The current password goes as the sign-in secret, never as typed. An account
// that still signs in with typed text ends as `notMoved` before anything is sent.
//
// The new password must not be the current one (`samePassword`). The server may
// know that as typed, from before the account moved or from an old backup, and
// could then open every key made here. This is the one place that checks it, and
// it can only know the current one (threat-model.md 4.2). It asks the server
// nothing, so it cannot tell a slip (the new password typed in the field for the
// current one) from an account whose password is the new one: it refuses both at
// every try, sends nothing, and leaves the draft as it was.
import { type EnableBody, type PreparedEnable, prepareEnable } from "./enable";
import { EnableFailure, enableFailureFor } from "./enable-failure";
import type { KeyDraft } from "./enable-lifecycle";
import {
	asKeyFlowError,
	couldNotAsk,
	type FlowPorts,
	type KeyFlowCode,
	KeyFlowError,
	mayHaveCommitted,
} from "./flow";
import type { MadeSet } from "./made-set";
import { type AccountKeys, type AdoptKeys, wipeAccountKeys } from "./open-keys";
import { recordCall, recordedKeySet } from "./records";
import { deriveSignInSecret, signInSecretFor } from "./secret";

/** The enable route's body: the prepared body plus the person's proof (`currentPassword` is the current sign-in secret). */
export type EnableRequest = EnableBody & {
	currentPassword: string;
	totpCode?: string;
	/** In the place of the keys the account has. */
	replace?: true;
};

/**
 * One step of signing in again, as a platform reports it. `rejected` is the
 * server saying no to what was typed (the core decides whether that is the
 * password or the code), `unreachable` is no answer at all.
 */
export type EnableSignInStep =
	| { status: "signedIn" | "twoFactor" }
	| {
			status: "error";
			kind: "rejected" | "rateLimited" | "unreachable" | "other";
	  };

export interface EnablePorts
	extends Pick<FlowPorts, "primitives" | "paint" | "prelogin" | "records"> {
	/** The signed-in account's id: the wraps are bound to it. */
	userId: string;
	/**
	 * POST /me/protection/enable. A refusal throws KeyFlowError with the code
	 * `classifyRefusal` gives; no answer at all is `unavailable`.
	 */
	enable(body: EnableRequest, idempotencyKey: string): Promise<void>;
	/**
	 * POST /me/protection/keys/open with the new sign-in secret; the answer
	 * comes back unread. A refusal throws KeyFlowError with the code
	 * `classifyRefusal` gives (`notFound` for an account with no keys).
	 */
	open(body: { authKey: string }): Promise<unknown>;
	/**
	 * Signs in again in place for a session the server finds too old: the
	 * password step, with the sign-in secret as it is to be sent ...
	 */
	signIn(secret: string): Promise<EnableSignInStep>;
	/** ... and the two-factor code step, when the first answered `twoFactor`. */
	verifyCode(code: string): Promise<EnableSignInStep>;
	/** A new Idempotency-Key for each send. */
	newKey(): string;
	/**
	 * Whether the account has keys that this phone did not make, with protection
	 * off: the new ones take their place. Read at each send.
	 */
	replaces(): boolean;
	/**
	 * Keeps the record that says this phone made the set (made-set.ts), without
	 * which it never turns protection on. Encrypted, and written by nothing else.
	 */
	remember(made: MadeSet): Promise<void>;
	/** The device's key holder, when it has one: it gets the keys once they read back. */
	adopt?: AdoptKeys;
}

/** Where a draft stands with the server. */
type Phase =
	/** Nothing is known to be stored: a send is allowed. */
	| "unsent"
	/** A send ended without a usable answer: the server may hold the keys. */
	| "unknown"
	/** The server answered the send: only the record and the read-back remain. */
	| "stored";

type Held = {
	prepared: PreparedEnable;
	idempotencyKey: string;
	phase: Phase;
	/** Sends made so far (a conflict only means "ours may be stored" after an earlier one). */
	sends: number;
	/** The record of the keys was written. */
	recorded: boolean;
	/** The last send was to replace a set. */
	replaced: boolean;
	/** Its keys are gone: nothing may be sent with it. */
	wiped: boolean;
	/** A send of it was not surely refused. A read-back with no keys does not take that back: the send may still land. */
	mayBeStored: boolean;
};

/** A draft that says whether the server may hold its keys: then its recovery key may be the account's. */
export type EnableDraft = KeyDraft & { mayBeStored: () => boolean };

export type EnableCallbacks = {
	makeKeys(password: string): Promise<EnableDraft>;
	save(
		draft: KeyDraft,
		input: { password: string; code: string | null },
	): Promise<void>;
};

const failure = (error: unknown) =>
	new EnableFailure(enableFailureFor(asKeyFlowError(error).code));

/** The code a sign-in step failure means at its stage: the same rule on every platform. */
function signInFailure(
	step: Extract<EnableSignInStep, { status: "error" }>,
	stage: "password" | "code",
): KeyFlowCode {
	switch (step.kind) {
		case "rejected":
			return stage === "password" ? "wrongPassword" : "wrongCode";
		case "rateLimited":
			return "rateLimited";
		case "unreachable":
			return "unavailable";
		case "other":
			return "failed";
	}
}

/**
 * `options.params` is for tests: a cheaper Argon2id set than the real one.
 * Every draft's keys are reachable only through its own `wipe`; `save` never
 * wipes (the sheet does, when it closes), and a draft this did not make, or
 * one already wiped, is refused.
 */
export function createEnableCallbacks(
	ports: EnablePorts,
	options?: Parameters<typeof prepareEnable>[2],
): EnableCallbacks {
	const drafts = new WeakMap<KeyDraft, Held>();

	async function signInAgain(secret: string, code: string | null) {
		let step = await ports.signIn(secret);
		let stage: "password" | "code" = "password";
		if (step.status === "twoFactor") {
			// The sheet asks for the code whenever it is on, so a missing one is a wrong one.
			if (!code) throw new KeyFlowError("wrongCode");
			stage = "code";
			step = await ports.verifyCode(code);
		}
		if (step.status === "error")
			throw new KeyFlowError(signInFailure(step, stage));
		if (step.status !== "signedIn") throw new KeyFlowError("failed");
	}

	/** The enable call, once more after signing in again when the session was too old (nothing was stored then). */
	async function sendEnable(request: EnableRequest, idempotencyKey: string) {
		try {
			await ports.enable(request, idempotencyKey);
		} catch (error) {
			if (asKeyFlowError(error).code !== "sessionNotFresh") throw error;
			await signInAgain(request.currentPassword, request.totpCode ?? null);
			await ports.enable(request, idempotencyKey);
		}
	}

	/** Whether this is the password the draft's keys were made for. Only its own salt says so: the account's gives another secret. */
	async function isPasswordOf({ prepared }: Held, password: string) {
		const { kdf, authKey } = prepared.body;
		return (await deriveSignInSecret(ports, password, kdf)) === authKey;
	}

	/**
	 * The one send of a draft. A device that knows the account by its keys, or
	 * whose record cannot be read, refuses first: a second key set would replace
	 * the one that opens the data. Unless that is what is asked: then nothing is
	 * sealed yet, which the server holds it to.
	 */
	async function send(
		held: Held,
		input: { password: string; code: string | null },
	) {
		let keyed: string | null;
		try {
			keyed = await recordedKeySet(ports.records);
		} catch {
			// Not `unreadable`: that says the keys are saved, and nothing was sent.
			throw new KeyFlowError("failed");
		}
		held.replaced = ports.replaces();
		if (keyed !== null && !held.replaced) throw new KeyFlowError("downgrade");
		const proof = await signInSecretFor(ports, input.password);
		if (proof.form === "old") throw new KeyFlowError("notMoved");
		if (await isPasswordOf(held, input.password))
			throw new KeyFlowError("samePassword");
		// The sheet may have closed meanwhile: a wiped draft sends nothing.
		if (held.wiped) throw new KeyFlowError("failed");
		const earlier = held.sends++;
		const mightAlready = held.mayBeStored;
		held.mayBeStored = true;
		try {
			await sendEnable(
				{
					...held.prepared.body,
					currentPassword: proof.secret,
					...(held.replaced && { replace: true as const }),
					...(input.code ? { totpCode: input.code } : {}),
				},
				held.idempotencyKey,
			);
		} catch (error) {
			const code = asKeyFlowError(error).code;
			// No answer, or a server failure (a gateway can answer 502 after the
			// commit), may have stored it. A conflict or a reused key means an
			// earlier send of this draft may have.
			if (mayHaveCommitted(code, earlier)) held.phase = "unknown";
			else held.mayBeStored = mightAlready;
			throw error;
		}
		held.phase = "stored";
	}

	/**
	 * Asks the server for the keys and compares them with the draft. `absent`
	 * is an account with no keys, or still with the ones that were to be replaced
	 * (they refuse the new secret); a mismatch, or a refusal that is neither "no
	 * keys" nor "could not ask", is `readBackFailed`; an answer that never came
	 * (`unavailable`, `serverError`, `rateLimited`) is thrown as it is, so it can be asked again.
	 */
	async function readBack(held: Held): Promise<{ answer: unknown } | "absent"> {
		let answer: unknown;
		try {
			answer = await ports.open({ authKey: held.prepared.body.authKey });
		} catch (error) {
			const code = asKeyFlowError(error).code;
			if (code === "notFound") return "absent";
			if (code === "wrongPassword" && held.replaced) return "absent";
			if (couldNotAsk(code)) throw error;
			throw new KeyFlowError("readBackFailed");
		}
		try {
			held.prepared.readBack(answer);
		} catch {
			throw new KeyFlowError("readBackFailed");
		}
		return { answer };
	}

	/** The server holds the keys: remember it on this device, then read them back. */
	async function finish(held: Held) {
		if (!held.recorded) {
			const { salt } = held.prepared.body.kdf;
			await recordCall(() => ports.records.keys.set(salt));
			held.recorded = true;
		}
		// Keys that are gone after the server accepted them are not ours.
		const read = await readBack(held);
		if (read === "absent") throw new KeyFlowError("readBackFailed");
		const keys = held.prepared.openKeys(read.answer);
		try {
			const { publicKey } = held.prepared.body;
			const { createdAt } = keys;
			await recordCall(() => ports.remember({ publicKey, createdAt }));
		} catch (error) {
			wipeAccountKeys(keys);
			throw error;
		}
		await handToHolder(keys);
	}
	/** Best effort: the keys are saved and checked, and an empty holder asks for the password. */
	async function handToHolder(keys: AccountKeys) {
		if (!ports.adopt) return wipeAccountKeys(keys);
		await ports.adopt(keys).catch(() => undefined);
	}

	return {
		async makeKeys(password) {
			let prepared: PreparedEnable;
			try {
				prepared = await prepareEnable(
					ports,
					{ userId: ports.userId, password },
					options,
				);
			} catch (error) {
				throw failure(error);
			}
			const held: Held = {
				prepared,
				idempotencyKey: ports.newKey(),
				phase: "unsent",
				sends: 0,
				recorded: false,
				replaced: false,
				wiped: false,
				mayBeStored: false,
			};
			const draft: EnableDraft = {
				keyText: prepared.recoveryKeyText,
				mayBeStored: () => held.mayBeStored,
				wipe: () => {
					held.wiped = true;
					prepared.wipe();
				},
			};
			drafts.set(draft, held);
			return draft;
		},

		async save(draft, input) {
			const held = drafts.get(draft);
			// Not made here, or wiped: nothing is sent (a send could not be read back).
			if (!held || held.wiped) throw new EnableFailure("failed");
			try {
				if (held.phase === "unknown") {
					// The last send may have committed: look before sending anything.
					if ((await readBack(held)) !== "absent") held.phase = "stored";
					else {
						held.idempotencyKey = ports.newKey();
						held.phase = "unsent";
					}
				}
				if (held.phase === "unsent") await send(held, input);
				await finish(held);
			} catch (error) {
				throw failure(error);
			}
		},
	};
}
