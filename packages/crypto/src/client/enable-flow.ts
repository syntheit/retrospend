// The enable sheet's two callbacks (makeKeys and save), over ports. Only the
// phone app uses them: a web page comes from the server, which must not see the
// keys being made (threat-model.md section 9). The adapter supplies how to ask
// its server, where its records live and how to sign in; this makes the
// keys, keeps each draft's secrets out of the sheet, sends them, reads them back and
// words every failure as an EnableFailure. Nothing here touches the network or
// storage.
//
// The keys come first and the password last, so the recovery key the person
// saves does not depend on what they type. What `save` does, each step only
// after the ones before it:
//
// - The two passwords must differ (`samePassword`). The server may know the
//   current one as typed, from before the account moved or from an old backup,
//   and could then open every key made here. It is compared as typed and before
//   any request: a proof with the new password in the field for the current one
//   would hand the server a value of it, under a salt the server chose
//   (threat-model.md 4.2).
// - Nothing may be in the way of turning protection on (`inTheWay`): the
//   password would change for nothing.
// - The device knows no key set of the account, unless it replaces one.
// - The current password is proved by signing in. Until then no wrap for the new
//   password exists. It goes as the sign-in secret, never as typed; an account
//   that still signs in with typed text ends as `notMoved`.
// - The keys are wrapped for the new password, once, and sent.
// - They are read back, the records are written, the device gets the keys, and
//   the draft's own are wiped.
//
// A body that left is final, whatever the server answered. It holds the live
// account key under the password: a server that kept a refused one and knows
// that password opens everything sealed later. So every later send and read-back
// is of that very body, and another new password (`passwordFixed`) takes a new
// draft, with another recovery key. The current password and the code can still
// be corrected.
//
// What `save` may do again. A send whose answer never came (`unavailable`), that failed on the
// server (a 5xx), or that was refused as a conflict or a reused key after an
// earlier send of the same draft, may
// have committed, so the keys are read back
// first. Keys that match are the success; no keys at all mean nothing was
// stored and a new send (a new Idempotency-Key) is allowed; anything else is
// final. A read-back that could not be made is not an answer: saving again
// makes it again and sends nothing. A send may land after such a read-back too:
// then the current password is the new one, and is refused as wrong. That is
// read back as well before it is said.
import { isSamePassword } from "../keys";
import { type EnableBody, type PreparedEnable, prepareKeys } from "./enable";
import {
	EnableFailure,
	enableFailureFor,
	type FailureCode,
} from "./enable-failure";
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
 * One step of signing in, as a platform reports it. `rejected` is the
 * server saying no to what was typed (the core decides whether that is the
 * password or the code), `triesSpent` that this account takes no sign-in from
 * here for an hour, `unreachable` is no answer at all.
 */
export type EnableSignInStep =
	| { status: "signedIn" | "twoFactor" }
	| {
			status: "error";
			kind: "rejected" | "rateLimited" | "triesSpent" | "unreachable" | "other";
	  };

export interface EnablePorts
	extends Pick<FlowPorts, "primitives" | "paint" | "prelogin" | "records"> {
	/** The signed-in account's id: the wraps are bound to it. */
	userId: string;
	/**
	 * What would refuse the turn-on now, by a name the platform has words for;
	 * null for nothing, or nothing the server can tell. No answer throws.
	 */
	inTheWay(): Promise<string | null>;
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
	 * Signs in in place, which proves the current password and gives the new
	 * session the server wants for this: the password step, with the sign-in
	 * secret as it is to be sent ...
	 */
	signIn(secret: string): Promise<EnableSignInStep>;
	/** ... and the two-factor code step, when the first answered `twoFactor`. It spends the code for signing in; the enable call only looks at it. */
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
	/** The new password's sign-in secret, for the turn-on that follows: only once the keys read back, and again at `prove`. */
	proved?(authKey: string): void;
}

/** How long a sign-in secret stays in memory for a next try. The platform drops it sooner, when the app leaves the screen (`forgetSecrets`). */
export const KEPT_SECRET_MS = 5 * 60_000;

/** Where a draft stands with the server. */
type Phase =
	/** Nothing is known to be stored: a send is allowed. */
	| "unsent"
	/** A send ended without a usable answer: the server may hold the keys. */
	| "unknown"
	/** The server answered the send: only the records and the read-back remain. */
	| "stored"
	/** All of it is done, and the keys are wiped. */
	| "done";

/** A sign-in secret kept for the next try. */
type Kept = { secret: string; until: number };

type Held = {
	keys: Awaited<ReturnType<typeof prepareKeys>>;
	/** The keys with the new password on them. */
	prepared: PreparedEnable | null;
	/** That body was sent, so it is the only one there will ever be. */
	left: boolean;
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
	/** The current password's, which the server took at a sign-in. */
	proof: Kept | null;
	/** The new password's, once the keys read back. */
	next: Kept | null;
};

/** What the sheet may ask of a draft. */
export type EnableDraft = KeyDraft & {
	/** Whether the server may hold its keys: then its recovery key may be the account's. */
	mayBeStored(): boolean;
	/** Whether its password is fixed: another one takes another draft. */
	hasLeft(): boolean;
	/**
	 * Hands the new password's secret to the device once more, for another try at
	 * the turn-on. False when it is not kept any more: the person types the password.
	 */
	prove(): boolean;
	/** Drops the secrets kept for a next try: the app left the screen, or the turn-on is over. */
	forgetSecrets(): void;
};

export type EnableTyped = {
	/** The new password. */
	next: string;
	/** The password the account has now. */
	current: string;
	code: string | null;
};

export type EnableCallbacks = {
	makeKeys(): Promise<EnableDraft>;
	save(draft: KeyDraft, typed: EnableTyped): Promise<void>;
};

/** No answer is the one failure with a word of its own here: the sheet says what that leaves open. */
function failure(error: unknown): EnableFailure {
	const { code, detail } = asKeyFlowError(error);
	const line: FailureCode =
		code === "unavailable" ? "unreachable" : enableFailureFor(code);
	return new EnableFailure(line, detail);
}

const keep = (secret: string): Kept => ({
	secret,
	until: Date.now() + KEPT_SECRET_MS,
});
const isKept = (kept: Kept | null): kept is Kept =>
	kept !== null && Date.now() < kept.until;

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
		case "triesSpent":
			return "triesSpent";
		case "unreachable":
			return "unavailable";
		case "other":
			return "failed";
	}
}

/**
 * `options.params` is for tests: a cheaper Argon2id set than the real one.
 * Every draft's keys are reachable only through its own `wipe` and `save`, which
 * wipes them once the device has them. A draft this did not make, or
 * one already wiped, is refused.
 */
export function createEnableCallbacks(
	ports: EnablePorts,
	options?: Parameters<typeof prepareKeys>[2],
): EnableCallbacks {
	const drafts = new WeakMap<KeyDraft, Held>();

	async function signIn(secret: string, code: string | null) {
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
			await signIn(request.currentPassword, request.totpCode ?? null);
			await ports.enable(request, idempotencyKey);
		}
	}

	/** The body that left is of one password. Its own salt tells, and nothing typed is kept to compare. */
	async function mustBeItsPassword({ prepared }: Held, password: string) {
		if (!prepared) return;
		const { kdf, authKey } = prepared.body;
		if ((await deriveSignInSecret(ports, password, kdf)) !== authKey)
			throw new KeyFlowError("passwordFixed");
	}

	/** The current sign-in secret, which the server took at a sign-in for this draft, at most some minutes ago. */
	async function proveCurrent(held: Held, typed: EnableTyped): Promise<string> {
		const proof = await signInSecretFor(ports, typed.current);
		if (proof.form === "old") throw new KeyFlowError("notMoved");
		if (!isKept(held.proof) || held.proof.secret !== proof.secret) {
			held.proof = null;
			await signIn(proof.secret, typed.code);
			held.proof = keep(proof.secret);
		}
		return proof.secret;
	}

	/** One send of a draft, with all that has to hold before it. */
	async function send(held: Held, typed: EnableTyped) {
		if (isSamePassword(typed.next, typed.current))
			throw new KeyFlowError("samePassword");
		const blocker = await ports.inTheWay();
		if (blocker !== null) throw new KeyFlowError("blocked", blocker);
		let keyed: string | null;
		try {
			keyed = await recordedKeySet(ports.records);
		} catch {
			// Not `unreadable`: that says the keys are saved, and nothing was sent.
			throw new KeyFlowError("failed");
		}
		// A second key set would replace the one that opens the data. Unless that is
		// what is asked: then nothing is sealed yet, which the server holds it to.
		held.replaced = ports.replaces();
		if (keyed !== null && !held.replaced) throw new KeyFlowError("downgrade");
		const secret = await proveCurrent(held, typed);
		if (!held.left || !held.prepared)
			held.prepared = await held.keys.withPassword(typed.next);
		// The sheet may have closed meanwhile: a wiped draft sends nothing.
		if (held.wiped) throw new KeyFlowError("failed");
		const earlier = held.sends++;
		const mightAlready = held.mayBeStored;
		held.mayBeStored = true;
		held.left = true;
		try {
			await sendEnable(
				{
					...held.prepared.body,
					currentPassword: secret,
					...(held.replaced && { replace: true as const }),
					...(typed.code ? { totpCode: typed.code } : {}),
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
	 * `send`, unless an earlier one landed after all. Then the password the
	 * person knows as the current one is not it any more, and nothing they type
	 * would be right: the keys are looked for before that is said.
	 */
	async function sendOrFind(held: Held, typed: EnableTyped) {
		const isOpen = held.mayBeStored;
		try {
			await send(held, typed);
		} catch (error) {
			if (!isOpen || asKeyFlowError(error).code !== "wrongPassword")
				throw error;
			held.phase = "unknown";
			if ((await lookForKeys(held)) === "absent") throw error;
		}
	}

	/**
	 * Asks the server for the keys and compares them with the draft. `absent`
	 * is an account with no keys, or still with the ones that were to be replaced
	 * (they refuse the new secret); a mismatch, or a refusal that is neither "no
	 * keys" nor "could not ask", is `readBackFailed`; an answer that never came
	 * (`unavailable`, `serverError`, `rateLimited`) is thrown as it is, so it can be asked again.
	 */
	async function readBack(
		held: Held,
		prepared: PreparedEnable,
	): Promise<{ answer: unknown } | "absent"> {
		let answer: unknown;
		try {
			answer = await ports.open({ authKey: prepared.body.authKey });
		} catch (error) {
			const code = asKeyFlowError(error).code;
			if (code === "notFound") return "absent";
			if (code === "wrongPassword" && held.replaced) return "absent";
			if (couldNotAsk(code)) throw error;
			throw new KeyFlowError("readBackFailed");
		}
		try {
			prepared.readBack(answer);
		} catch {
			throw new KeyFlowError("readBackFailed");
		}
		return { answer };
	}

	/** After a send nobody can tell of: whether it is stored. If not, another send is allowed, under a new key. */
	async function lookForKeys(held: Held): Promise<"stored" | "absent"> {
		if (!held.prepared) throw new KeyFlowError("failed");
		if ((await readBack(held, held.prepared)) !== "absent") {
			held.phase = "stored";
			return "stored";
		}
		held.idempotencyKey = ports.newKey();
		held.phase = "unsent";
		return "absent";
	}

	/** The server holds the keys: remember it on this device, read them back, and let the draft's go. */
	async function finish(held: Held) {
		const { prepared } = held;
		if (!prepared) throw new KeyFlowError("failed");
		if (!held.recorded) {
			const { salt } = prepared.body.kdf;
			await recordCall(() => ports.records.keys.set(salt));
			held.recorded = true;
		}
		// Keys that are gone after the server accepted them are not ours.
		const read = await readBack(held, prepared);
		if (read === "absent") throw new KeyFlowError("readBackFailed");
		const keys = prepared.openKeys(read.answer);
		try {
			const { publicKey, authKey } = prepared.body;
			const { createdAt } = keys;
			await recordCall(() => ports.remember({ publicKey, createdAt }));
			// The sheet that made it may be gone by now.
			if (!held.wiped) held.next = keep(authKey);
		} catch (error) {
			wipeAccountKeys(keys);
			throw error;
		}
		await handToHolder(keys);
		held.phase = "done";
		held.proof = null;
		held.keys.wipe();
	}
	/** Best effort: the keys are saved and checked, and an empty holder asks for the password. */
	async function handToHolder(keys: AccountKeys) {
		if (!ports.adopt) return wipeAccountKeys(keys);
		await ports.adopt(keys).catch(() => undefined);
	}

	return {
		async makeKeys() {
			let keys: Held["keys"];
			try {
				keys = await prepareKeys(ports, { userId: ports.userId }, options);
			} catch (error) {
				throw failure(error);
			}
			const held: Held = {
				keys,
				prepared: null,
				left: false,
				idempotencyKey: ports.newKey(),
				phase: "unsent",
				sends: 0,
				recorded: false,
				replaced: false,
				wiped: false,
				mayBeStored: false,
				proof: null,
				next: null,
			};
			const forgetSecrets = () => {
				held.proof = null;
				held.next = null;
			};
			const draft: EnableDraft = {
				keyText: keys.recoveryKeyText,
				mayBeStored: () => held.mayBeStored,
				hasLeft: () => held.left,
				prove() {
					if (!isKept(held.next)) {
						held.next = null;
						return false;
					}
					ports.proved?.(held.next.secret);
					return true;
				},
				forgetSecrets,
				wipe() {
					held.wiped = true;
					forgetSecrets();
					draft.keyText = "";
					keys.wipe();
				},
			};
			drafts.set(draft, held);
			return draft;
		},

		async save(draft, typed) {
			const held = drafts.get(draft);
			// Not made here, wiped or done with: nothing is sent (a send could not be read back).
			if (!held || held.wiped || held.phase === "done")
				throw new EnableFailure("failed");
			try {
				if (held.left && held.phase !== "stored")
					await mustBeItsPassword(held, typed.next);
				// The last send may have committed: look before anything else.
				if (held.phase === "unknown") await lookForKeys(held);
				if (held.phase === "unsent") await sendOrFind(held, typed);
				await finish(held);
				draft.keyText = "";
				if (isKept(held.next)) ports.proved?.(held.next.secret);
			} catch (error) {
				throw failure(error);
			}
		},
	};
}
