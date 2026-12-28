// The enable sheet's callbacks over a scripted server (src/client/enable-flow.ts):
// what has to hold before anything is sent, the one body of a draft, the read-back
// that follows and its digest check, signing in to prove the current password, the words each failure gets, and what a draft keeps
// and wipes. The server here answers what it stored, so each test spoils one
// thing in the answer.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	ARGON2_DEFAULT,
	fromBase64Url,
	type Primitives,
	recoveryWrapDigest,
	toBase64Url,
	wrapKey,
} from "../src";
import {
	type AccountKeys,
	createEnableCallbacks,
	createEnableLifecycle,
	deriveSignInSecret,
	type EnableDraft,
	type EnablePorts,
	type EnableRequest,
	type EnableSignInStep,
	FAILURE_CODES,
	failureCode,
	isFinalFailure,
	type KeyDraft,
	type KeyFlowCode,
	KeyFlowError,
	type LookupAnswer,
	type MadeSet,
} from "../src/client";
import { KEPT_SECRET_MS, keptSecrets } from "../src/client/kept-secrets";
import { createWebPrimitives } from "../src/web";
import { fakeRecords } from "./fake-records";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const USER_ID = "0b1f2e3d-4c5b-4a69-8877-665544332211";
const OPTIONS = { params: ARGON2_DEFAULT };

/** What prelogin answers for the account before it is keyed, and what its password derives to. */
const NOW = {
	salt: toBase64Url(new Uint8Array(16).fill(7)),
	...ARGON2_DEFAULT,
};
let p: Primitives;
let secret: string;
beforeAll(async () => {
	p = await createWebPrimitives();
	secret = await deriveSignInSecret(
		{ primitives: async () => p },
		"old password 1",
		NOW,
	);
});

type Answer = Record<string, unknown>;

/** A scripted server: stores what enable was sent and answers keys/open from it. */
function setup(
	over: {
		spoil?: (
			answer: Answer,
			sent: EnableRequest,
			accountKey: Uint8Array,
		) => void;
		enable?: EnablePorts["enable"];
		open?: EnablePorts["open"];
		signIn?: EnablePorts["signIn"];
		verifyCode?: EnablePorts["verifyCode"];
		replaces?: true;
	} = {},
) {
	const wiped: Uint8Array[] = [];
	const randoms: Uint8Array[] = [];
	const prims: Primitives = {
		...p,
		randomBytes: (n) => {
			const out = p.randomBytes(n);
			randoms.push(out);
			return out;
		},
		wipe: (b) => {
			wiped.push(b);
			p.wipe(b);
		},
	};
	/** The account key: the first 32 random bytes the flow asked for. */
	const accountKey = () => randoms.find((r) => r.length === 32) as Uint8Array;
	let stored: EnableRequest | null = null;
	const sent: { body: EnableRequest; key: string }[] = [];
	const honest = (body: EnableRequest): Answer => {
		const wrap = (role: string) => {
			const w = body.wraps.find((x) => x.role === role);
			return { id: crypto.randomUUID(), ...w };
		};
		const recovery = fromBase64Url(
			body.wraps.find((w) => w.role === "ak-recovery")?.wrapped ?? "",
		) as Uint8Array;
		return {
			version: 1,
			createdAt: "2026-11-19T10:00:00.000Z",
			kdf: { ...body.kdf },
			publicKey: body.publicKey,
			wraps: [wrap("ak-password"), wrap("private-key"), wrap("collection-key")],
			recoveryWrapDigest: toBase64Url(recoveryWrapDigest(p, recovery)),
		};
	};
	const ports = {
		primitives: async () => prims,
		paint: vi.fn(async () => {}),
		userId: USER_ID,
		enable: vi.fn(
			over.enable ??
				(async (body: EnableRequest, key: string) => {
					stored = body;
					sent.push({ body, key });
				}),
		),
		open: vi.fn(
			over.open ??
				(async () => {
					if (!stored) throw new KeyFlowError("notFound");
					const answer = honest(stored);
					over.spoil?.(answer, stored, accountKey());
					return JSON.parse(JSON.stringify(answer));
				}),
		),
		signIn: vi.fn(
			over.signIn ?? (async () => ({ status: "signedIn" }) as EnableSignInStep),
		),
		verifyCode: vi.fn(
			over.verifyCode ??
				(async () => ({ status: "signedIn" }) as EnableSignInStep),
		),
		prelogin: vi.fn(
			async (): Promise<LookupAnswer> => ({
				body: { signIn: "argon2id", kdf: NOW },
			}),
		),
		records: fakeRecords(),
		replaces: vi.fn(() => over.replaces === true),
		remember: vi.fn(async (_made: MadeSet) => {}),
		adopt: vi.fn(async (_keys: AccountKeys) => {}),
		inTheWay: vi.fn(async (): Promise<string | null> => null),
		proved: vi.fn((_authKey: string) => {}),
		newKey: (() => {
			let n = 0;
			return () => `key-${++n}`;
		})(),
	} satisfies EnablePorts;
	const callbacks = createEnableCallbacks(ports, OPTIONS);
	/** The server commits a request (as a send that then loses its answer does). */
	const commit = (body: EnableRequest, key: string) => {
		stored = body;
		sent.push({ body, key });
	};
	/** Lets go of all that this server was sent. */
	const forget = () => {
		stored = null;
		sent.length = 0;
		ports.enable.mockReset();
		ports.open.mockReset();
	};
	return { ports, callbacks, sent, wiped, accountKey, commit, forget };
}

/** Everything nobody holds is gone after it. */
async function collect() {
	setFlagsFromString("--expose_gc");
	const gc = runInNewContext("gc") as () => void;
	for (let i = 0; i < 3; i++) {
		await new Promise((done) => setImmediate(done));
		gc();
	}
}

const INPUT = {
	next: "new password 1A",
	current: "old password 1",
	code: null as string | null,
};
const failsWith = async (run: Promise<unknown>, code: string) => {
	const error = await run.then(
		() => null,
		(e: unknown) => e,
	);
	expect(failureCode(error)).toBe(code);
};

describe("a draft wiped while the record of the keys is read", () => {
	it("sends nothing: the sheet that made it is gone", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.records.keys.get.mockImplementationOnce(async () => {
			draft.wipe();
			return null;
		});
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.enable).not.toHaveBeenCalled();
	});
});

describe("makeKeys", () => {
	it("makes keys once, shows the key text and sends nothing", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		expect(draft.keyText.length).toBeGreaterThan(40);
		expect(s.ports.enable).not.toHaveBeenCalled();
		expect(s.ports.open).not.toHaveBeenCalled();
		// No Argon2id run either: the recovery key does not depend on a password.
		expect(s.ports.paint).not.toHaveBeenCalled();
	});

	it("rejects with an EnableFailure and holds no keys when the parameters are refused", async () => {
		const s = setup();
		const bad = createEnableCallbacks(s.ports, {
			params: { memoryKiB: 1024, passes: 1 },
		});
		await failsWith(bad.makeKeys(), "answerRefused");
	});

	it("wipes only its own draft's keys: another draft still saves and reads back", async () => {
		const s = setup();
		const a = await s.callbacks.makeKeys();
		const b = await s.callbacks.makeKeys();
		a.wipe();
		await failsWith(s.callbacks.save(a, INPUT), "failed");
		await s.callbacks.save(b, INPUT);
	});
});

describe("save", () => {
	it("sends the body with the current sign-in secret, and the code only when there is one", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: null,
		});
		const first = s.sent[0]?.body as EnableRequest;
		expect(first.currentPassword).toBe(secret);
		expect("totpCode" in first).toBe(false);
		expect(first.wraps).toHaveLength(4);
		const again = setup();
		const d2 = await again.callbacks.makeKeys();
		await again.callbacks.save(d2, {
			...INPUT,
			current: "old password 1",
			code: "123456",
		});
		expect(again.sent[0]?.body.totpCode).toBe("123456");
	});

	it("never sends either password or the recovery key text", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		const { keyText } = draft;
		await s.callbacks.save(draft, INPUT);
		const wire = JSON.stringify(s.sent[0]?.body);
		expect(wire).not.toContain(INPUT.next);
		expect(wire).not.toContain(INPUT.current);
		expect(wire).not.toContain(keyText);
	});

	it("sends each attempt under its own Idempotency-Key, and a new key for the next draft", async () => {
		let refuse = true;
		const s = setup({
			enable: async (body, key) => {
				if (refuse) {
					s.sent.push({ body, key });
					throw new KeyFlowError("wrongPassword");
				}
				s.commit(body, key);
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "wrongPassword");
		refuse = false;
		await s.callbacks.save(draft, INPUT);
		// Another device, which knows of no keys.
		s.ports.records.state.keys = null;
		const other = await s.callbacks.makeKeys();
		await s.callbacks.save(other, INPUT);
		// A refusal stored nothing, so the draft's second try is the same send; the next draft is its own.
		expect(s.sent.map((x) => x.key)).toEqual(["key-1", "key-1", "key-2"]);
	});

	it("reads the keys back with the new sign-in secret and says nothing when they match", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.open).toHaveBeenCalledWith({
			authKey: s.sent[0]?.body.authKey,
		});
	});

	it("records the account as keyed once the server has the keys, even if the read-back then fails", async () => {
		const s = setup({ spoil: (a) => (a.recoveryWrapDigest = null) });
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
		expect(s.ports.records.keys.set).toHaveBeenCalledTimes(1);
		const refused = setup({
			enable: async () => {
				throw new KeyFlowError("wrongPassword");
			},
		});
		const d2 = await refused.callbacks.makeKeys();
		await failsWith(refused.callbacks.save(d2, INPUT), "wrongPassword");
		expect(refused.ports.records.keys.set).not.toHaveBeenCalled();
	});

	it("is final when this device cannot save that the account is keyed, and the keys are not sent again", async () => {
		const s = setup();
		s.ports.records.keys.set.mockRejectedValue(new Error("storage"));
		const draft = await s.callbacks.makeKeys();
		const error = await s.callbacks.save(draft, INPUT).then(
			() => null,
			(e: unknown) => e,
		);
		expect(failureCode(error)).toBe("deviceRecordNotSaved");
		expect(isFinalFailure(failureCode(error))).toBe(true);
		await s.callbacks.save(draft, INPUT).catch(() => undefined);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("wipes the draft's keys and its recovery key once the device has them, and never sends with it again", async () => {
		const s = setup();
		let atHandover = false;
		s.ports.adopt.mockImplementation(async () => {
			atHandover = s.accountKey().some((x) => x !== 0);
		});
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(atHandover).toBe(true);
		expect(s.accountKey().every((x) => x === 0)).toBe(true);
		expect(draft.keyText).toBe("");
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("keeps the draft's keys while the read-back has no answer", async () => {
		const s = setup();
		s.ports.open.mockRejectedValueOnce(new KeyFlowError("unavailable"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(s.accountKey().some((x) => x !== 0)).toBe(true);
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("refuses a draft it did not make and one that was wiped, before sending anything", async () => {
		const s = setup();
		const stranger: KeyDraft = { keyText: "x", wipe: () => {} };
		await failsWith(s.callbacks.save(stranger, INPUT), "failed");
		const draft = await s.callbacks.makeKeys();
		draft.wipe();
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.enable).not.toHaveBeenCalled();
	});
});

describe("the record of a set this phone made", () => {
	it("is written once the keys read back: the public key it made, and the set's date", async () => {
		let kept = -1;
		const s = setup();
		s.ports.adopt.mockImplementation(async () => {
			kept = s.ports.remember.mock.calls.length;
		});
		const draft = await s.callbacks.makeKeys();
		expect(s.ports.remember).not.toHaveBeenCalled();
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.remember.mock.calls).toEqual([
			[
				{
					publicKey: s.sent[0]?.body.publicKey,
					createdAt: "2026-11-19T10:00:00.000Z",
				},
			],
		]);
		// Before the phone holds the keys.
		expect(kept).toBe(1);
	});

	it("is not written for keys that do not read back", async () => {
		const s = setup({ spoil: (a) => (a.recoveryWrapDigest = null) });
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
		expect(s.ports.remember).not.toHaveBeenCalled();
	});

	it("that cannot be written ends the flow, with the keys not handed over", async () => {
		const s = setup();
		s.ports.remember.mockRejectedValue(new Error("full"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "deviceRecordNotSaved");
		expect(s.ports.adopt).not.toHaveBeenCalled();
	});
});

describe("new keys in the place of a set this phone did not make", () => {
	it("are sent as a replacement, though the device knows the account by its keys", async () => {
		const s = setup({ replaces: true });
		s.ports.records.state.keys = NOW.salt;
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(s.sent[0]?.body.replace).toBe(true);
		expect(s.sent[0]?.body.currentPassword).toBe(secret);
		expect(s.ports.records.state.keys).toBe(s.sent[0]?.body.kdf.salt);
		expect(s.ports.remember).toHaveBeenCalledTimes(1);
	});

	it("are never sent as one otherwise, and a device that knows the keys still refuses", async () => {
		const s = setup();
		await s.callbacks.save(await s.callbacks.makeKeys(), INPUT);
		expect("replace" in (s.sent[0]?.body ?? {})).toBe(false);
		const known = setup();
		known.ports.records.state.keys = NOW.salt;
		const draft = await known.callbacks.makeKeys();
		await failsWith(known.callbacks.save(draft, INPUT), "answerRefused");
		expect(known.ports.enable).not.toHaveBeenCalled();
	});

	it("are sent again after a send that got lost on the way: the old set refuses the new secret", async () => {
		let lost = true;
		const s = setup({
			replaces: true,
			enable: async (body, key) => {
				if (lost) throw new KeyFlowError("unavailable");
				s.commit(body, key);
			},
		});
		const open = s.ports.open.getMockImplementation() as EnablePorts["open"];
		s.ports.open.mockImplementation(async (body) => {
			if (s.sent.length === 0) throw new KeyFlowError("wrongPassword");
			return open(body);
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		lost = false;
		await s.callbacks.save(draft, INPUT);
		expect(s.sent.map((x) => x.key)).toEqual(["key-2"]);
	});
});

describe("the account's current password as the new one", () => {
	it.each([
		["as it is", "old password 1", "old password 1"],
		// Composed and decomposed: Argon2id gets the same bytes.
		[
			"however its letters are composed",
			"pass\u00e9 parfait 12",
			"passe\u0301 parfait 12",
		],
	])(
		"is refused before any request, %s: a proof would give the server a value of it",
		async (_n, next, current) => {
			const s = setup();
			const draft = await s.callbacks.makeKeys();
			const typed = { next, current, code: null };
			await failsWith(s.callbacks.save(draft, typed), "samePassword");
			for (const port of ["prelogin", "inTheWay", "signIn", "enable", "open"])
				expect(s.ports[port as "signIn"]).not.toHaveBeenCalled();
			expect(isFinalFailure("samePassword")).toBe(false);
		},
	);

	it("costs nothing: the same draft then goes with another one", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		const slip = { ...INPUT, current: INPUT.next };
		await failsWith(s.callbacks.save(draft, slip), "samePassword");
		expect(draft.hasLeft()).toBe(false);
		await s.callbacks.save(draft, INPUT);
		expect(s.sent.map((x) => x.key)).toEqual(["key-1"]);
	});
});

describe("before anything is sent", () => {
	const NOTHING = ["enable", "open", "remember", "adopt", "proved"] as const;
	const nothingSent = (s: ReturnType<typeof setup>) => {
		for (const port of NOTHING) expect(s.ports[port]).not.toHaveBeenCalled();
	};

	it("what is in the way is named, and stops the proof too", async () => {
		const s = setup();
		s.ports.inTheWay.mockResolvedValue("import_waiting");
		const draft = await s.callbacks.makeKeys();
		const error = await s.callbacks.save(draft, INPUT).then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toMatchObject({ code: "blocked", detail: "import_waiting" });
		expect(s.ports.signIn).not.toHaveBeenCalled();
		nothingSent(s);
		s.ports.inTheWay.mockResolvedValue(null);
		await s.callbacks.save(draft, INPUT);
	});

	it("no answer to that stops it as well", async () => {
		const s = setup();
		s.ports.inTheWay.mockRejectedValue(new KeyFlowError("unavailable"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(s.ports.signIn).not.toHaveBeenCalled();
		nothingSent(s);
	});

	it("the current password is proved: a wrong one costs neither the keys nor the new password", async () => {
		const s = setup();
		s.ports.signIn.mockResolvedValueOnce({
			status: "error",
			kind: "rejected",
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(
			s.callbacks.save(draft, { ...INPUT, current: "a slip" }),
			"wrongPassword",
		);
		nothingSent(s);
		expect(draft.hasLeft()).toBe(false);
		// Any other new password still goes with these keys.
		const other = { ...INPUT, next: "another new one 2B" };
		await s.callbacks.save(draft, other);
		expect(s.sent).toHaveLength(1);
	});

	it("wraps the keys for no password before that proof", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.paint.mockClear();
		let runs = 0;
		s.ports.signIn.mockImplementationOnce(async () => {
			runs = s.ports.paint.mock.calls.length;
			return { status: "error", kind: "unreachable" };
		});
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		// One Argon2id run, for the current password.
		expect(runs).toBe(1);
		expect(s.ports.paint).toHaveBeenCalledTimes(1);
	});

	it("proves with the secret, not what was typed, and with the code where the account has one", async () => {
		const s = setup({ signIn: async () => ({ status: "twoFactor" }) });
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "wrongCode");
		expect(s.ports.verifyCode).not.toHaveBeenCalled();
		await s.callbacks.save(draft, { ...INPUT, code: "123456" });
		expect(s.ports.signIn.mock.calls).toEqual([[secret], [secret]]);
		expect(s.ports.verifyCode.mock.calls).toEqual([["123456"]]);
		// One code for both: the enable call only looks at it.
		expect(s.sent[0]?.body.totpCode).toBe("123456");
	});

	describe("a proof is kept, because a second sign-in with the same code is refused", () => {
		afterEach(() => vi.useRealTimers());
		const refusedOnce = async () => {
			const s = setup();
			s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongCode"));
			const draft = await s.callbacks.makeKeys();
			await failsWith(s.callbacks.save(draft, INPUT), "wrongCode");
			expect(s.ports.signIn).toHaveBeenCalledTimes(1);
			return { s, draft };
		};

		it("for the next try", async () => {
			const { s, draft } = await refusedOnce();
			await s.callbacks.save(draft, { ...INPUT, code: "222222" });
			expect(s.ports.signIn).toHaveBeenCalledTimes(1);
		});

		it("five minutes at most, counted from the proof", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const { s, draft } = await refusedOnce();
			vi.setSystemTime(Date.now() + KEPT_SECRET_MS);
			await s.callbacks.save(draft, INPUT);
			expect(s.ports.signIn).toHaveBeenCalledTimes(2);
		});

		it("not once the app left the screen, nor for another password", async () => {
			const { s, draft } = await refusedOnce();
			draft.forgetSecrets();
			s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongCode"));
			await failsWith(s.callbacks.save(draft, INPUT), "wrongCode");
			expect(s.ports.signIn).toHaveBeenCalledTimes(2);
			s.ports.signIn.mockResolvedValueOnce({
				status: "error",
				kind: "rejected",
			});
			await failsWith(
				s.callbacks.save(draft, { ...INPUT, current: "a slip" }),
				"wrongPassword",
			);
			expect(s.ports.signIn).toHaveBeenCalledTimes(3);
		});

		it("not when the app left the screen while it was made", async () => {
			const s = setup();
			const draft = await s.callbacks.makeKeys();
			s.ports.signIn.mockImplementationOnce(async () => {
				draft.forgetSecrets();
				return { status: "signedIn" };
			});
			s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongCode"));
			await failsWith(s.callbacks.save(draft, INPUT), "wrongCode");
			await s.callbacks.save(draft, INPUT);
			expect(s.ports.signIn).toHaveBeenCalledTimes(2);
		});
	});
});

describe("a sheet that closed in the middle of a save", () => {
	it("signs nobody in once its password is worked out", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.paint.mockImplementationOnce(async () => draft.wipe());
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.prelogin).toHaveBeenCalledTimes(1);
		expect(s.ports.signIn).not.toHaveBeenCalled();
	});

	it("spends no two-factor code", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.signIn.mockImplementationOnce(async () => {
			draft.wipe();
			return { status: "twoFactor" };
		});
		const typed = { ...INPUT, code: "123456" };
		await failsWith(s.callbacks.save(draft, typed), "failed");
		expect(s.ports.verifyCode).not.toHaveBeenCalled();
	});

	it("does not send again after signing in anew", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.enable.mockImplementationOnce(async () => {
			s.ports.signIn.mockImplementationOnce(async () => {
				draft.wipe();
				return { status: "signedIn" };
			});
			throw new KeyFlowError("sessionNotFresh");
		});
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.signIn).toHaveBeenCalledTimes(2);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("still records that the account is keyed, once the server took the keys", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.enable.mockImplementationOnce(async (body, key) => {
			s.commit(body, key);
			draft.wipe();
		});
		await s.callbacks.save(draft, INPUT).catch(() => undefined);
		expect(s.ports.records.keys.set.mock.calls).toEqual([
			[s.sent[0]?.body.kdf.salt],
		]);
	});
});

describe("a body that left is the draft's only one", () => {
	it("whatever the server answered, another new password never goes out with these keys", async () => {
		// The server takes any password at the proof, keeps what it was sent and
		// refuses it. It knows the person's password from before.
		const kept: EnableRequest[] = [];
		const s = setup({
			enable: async (body) => {
				kept.push(body);
				throw new KeyFlowError("wrongPassword");
			},
		});
		const draft = await s.callbacks.makeKeys();
		const real = "old password 1";
		await failsWith(
			s.callbacks.save(draft, { next: real, current: "a slip", code: null }),
			"wrongPassword",
		);
		await failsWith(
			s.callbacks.save(draft, { next: real, current: real, code: null }),
			"samePassword",
		);
		await failsWith(s.callbacks.save(draft, INPUT), "passwordFixed");
		expect(kept).toHaveLength(1);
		expect(draft.hasLeft()).toBe(true);
		// The way on is a new draft, whose keys that server never had.
		const other = await s.callbacks.makeKeys();
		expect(other.keyText).not.toBe(draft.keyText);
		await failsWith(s.callbacks.save(other, INPUT), "wrongPassword");
		expect(kept[1]?.publicKey).not.toBe(kept[0]?.publicKey);
	});

	it("goes out again byte for byte, so a first send that lands late is the one that reads back", async () => {
		const bodies: EnableRequest[] = [];
		const s = setup({
			enable: async (body) => {
				bodies.push(body);
				throw new KeyFlowError("unavailable");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(bodies).toHaveLength(2);
		expect(bodies[1]).toEqual(bodies[0]);
		s.commit(bodies[0] as EnableRequest, "key-1");
		await s.callbacks.save(draft, INPUT);
		expect(bodies).toHaveLength(2);
	});

	it("leaves the current password and the code to be corrected", async () => {
		const s = setup();
		s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongCode"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(
			s.callbacks.save(draft, { ...INPUT, current: "x", code: "111111" }),
			"wrongCode",
		);
		await s.callbacks.save(draft, { ...INPUT, code: "222222" });
		expect(s.sent[0]?.body).toMatchObject({
			currentPassword: secret,
			totpCode: "222222",
		});
	});
});

describe("a send that landed after all", () => {
	/** The first send gets no answer. A read-back finds nothing, and then it lands. */
	const late = async (over: Parameters<typeof setup>[0] = {}) => {
		const s = setup(over);
		let first: [EnableRequest, string] | undefined;
		s.ports.enable.mockImplementationOnce(async (...send) => {
			first = send;
			throw new KeyFlowError("unavailable");
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		const land = () => s.commit(...(first as [EnableRequest, string]));
		return { s, draft, land };
	};

	it("is found first on a retry, whatever would stop a new send by now", async () => {
		const { s, draft, land } = await late();
		land();
		// All of these are so once it landed, and none of them may be said.
		s.ports.inTheWay.mockResolvedValue("import_waiting");
		s.ports.records.state.keys = NOW.salt;
		s.ports.signIn.mockResolvedValue({ status: "error", kind: "rejected" });
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
		expect(s.ports.remember).toHaveBeenCalledTimes(1);
	});

	it("is found by every later try, also when one stopped after a read-back that found nothing", async () => {
		const { s, draft, land } = await late();
		s.ports.inTheWay.mockResolvedValueOnce("import_waiting");
		await failsWith(s.callbacks.save(draft, INPUT), "blocked");
		land();
		// The password the account has now, which is the new one.
		await s.callbacks.save(draft, { ...INPUT, current: INPUT.next });
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
		expect(s.ports.remember).toHaveBeenCalledTimes(1);
	});

	it("and one the server answered goes straight to what is left", async () => {
		const s = setup();
		s.ports.open.mockRejectedValueOnce(new KeyFlowError("unavailable"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		s.ports.inTheWay.mockResolvedValue("import_waiting");
		s.ports.signIn.mockClear();
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.signIn).not.toHaveBeenCalled();
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it.each([
		["the proof", true],
		["the send, of a session grown old", false],
	])(
		"is looked for before the current password is called wrong, by %s",
		async (_n, atProof) => {
			const { s, draft, land } = await late();
			if (atProof) draft.forgetSecrets();
			const wrong: EnableSignInStep = { status: "error", kind: "rejected" };
			// It lands between the read-back and this.
			s.ports.signIn.mockImplementationOnce(async () => {
				land();
				return wrong;
			});
			s.ports.enable.mockRejectedValueOnce(new KeyFlowError("sessionNotFresh"));
			await s.callbacks.save(draft, INPUT);
			expect(s.sent).toHaveLength(1);
			expect(s.ports.remember).toHaveBeenCalledTimes(1);
		},
	);

	it("also while it replaces a set, where the server itself calls the password wrong", async () => {
		const { s, draft, land } = await late({ replaces: true });
		s.ports.enable.mockImplementationOnce(async () => {
			land();
			throw new KeyFlowError("wrongPassword");
		});
		await s.callbacks.save(draft, INPUT);
		expect(s.sent).toHaveLength(1);
	});

	it("is not there: then the password is wrong, and is called so", async () => {
		const { s, draft } = await late();
		draft.forgetSecrets();
		s.ports.signIn.mockResolvedValueOnce({
			status: "error",
			kind: "rejected",
		});
		await failsWith(s.callbacks.save(draft, INPUT), "wrongPassword");
		expect(draft.mayBeStored()).toBe(true);
	});
});

describe("the new sign-in secret, for the turn-on that follows", () => {
	afterEach(() => vi.useRealTimers());

	it("goes to the device only once the keys read back", async () => {
		const s = setup();
		s.ports.open.mockRejectedValueOnce(new KeyFlowError("unavailable"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(draft.prove()).toBe(false);
		expect(s.ports.proved).not.toHaveBeenCalled();
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.proved.mock.calls).toEqual([[s.sent[0]?.body.authKey]]);
	});

	it.each([
		["five minutes later", () => vi.setSystemTime(Date.now() + KEPT_SECRET_MS)],
		["once the app left the screen", (d: EnableDraft) => d.forgetSecrets()],
		["once the sheet closed", (d: EnableDraft) => d.wipe()],
	])("can be handed over again, but not %s", async (_n, end) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(draft.prove()).toBe(true);
		expect(s.ports.proved).toHaveBeenCalledTimes(2);
		end(draft);
		expect(draft.prove()).toBe(false);
		expect(s.ports.proved).toHaveBeenCalledTimes(2);
	});

	it("is not kept when the app left the screen during the save, and still serves the turn-on that runs", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		s.ports.enable.mockImplementationOnce(async (body, key) => {
			s.commit(body, key);
			draft.forgetSecrets();
		});
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.proved).toHaveBeenCalledTimes(1);
		expect(draft.prove()).toBe(false);
		expect(s.ports.proved).toHaveBeenCalledTimes(1);
	});

	it("is dropped by a timer after five minutes, not at the next look", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const kept = keptSecrets();
		kept.keep("proof", "old", kept.since());
		vi.advanceTimersByTime(KEPT_SECRET_MS - 1);
		// A new one has its own five minutes.
		kept.keep("proof", "new", kept.since());
		vi.advanceTimersByTime(KEPT_SECRET_MS - 1);
		expect(kept.get("proof")).toBe("new");
		vi.advanceTimersByTime(1);
		expect(kept.get("proof")).toBeNull();
	});

	// Its body has the secret in it. What it sent shares the wraps with it.
	it.each([
		["is done", "done"],
		["ended without an answer and the sheet closed", "closed"],
		["the sheet did not wait for", "left"],
	])("is nowhere in a draft whose save %s", async (_n, end) => {
		const isDone = end === "done";
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		let wraps: WeakRef<object> | undefined;
		s.ports.enable.mockImplementationOnce(async (body, key) => {
			wraps = new WeakRef(body.wraps);
			if (end === "left") draft.wipe();
			if (!isDone) throw new KeyFlowError("unavailable");
			s.commit(body, key);
		});
		const run = s.callbacks.save(draft, INPUT);
		if (isDone) await run;
		else await failsWith(run, "unreachable");
		s.forget();
		await collect();
		expect(wraps?.deref() === undefined).toBe(end !== "closed");
		draft.wipe();
		await collect();
		expect(wraps?.deref()).toBeUndefined();
		// The draft itself is still here.
		expect(draft.keyText).toBe("");
	});

	it.each(["remember", "adopt"] as const)(
		"is handed to nobody when the sheet closed while it was saved, at %s",
		async (port) => {
			const s = setup();
			const draft = await s.callbacks.makeKeys();
			s.ports[port].mockImplementation(async () => draft.wipe());
			await s.callbacks.save(draft, INPUT);
			expect(s.ports.proved).not.toHaveBeenCalled();
		},
	);
});

describe("read-back", () => {
	const wrapItem = (a: Answer, role: string) =>
		(a.wraps as Answer[]).find((x) => x.role === role) as Answer;
	const spoiled: [
		string,
		(a: Answer, sent: EnableRequest, accountKey: Uint8Array) => void,
	][] = [
		[
			"another ak-recovery digest",
			(a) => {
				const d = fromBase64Url(a.recoveryWrapDigest as string) as Uint8Array;
				d[0] = (d[0] ?? 0) ^ 1;
				a.recoveryWrapDigest = toBase64Url(d);
			},
		],
		["no digest", (a) => (a.recoveryWrapDigest = null)],
		["a digest of the wrong length", (a) => (a.recoveryWrapDigest = "AAAA")],
		["other kdf parameters", (a) => ((a.kdf as Answer).passes = 9)],
		[
			"another salt",
			(a) => ((a.kdf as Answer).salt = toBase64Url(new Uint8Array(16))),
		],
		[
			"another public key",
			(a) => (a.publicKey = toBase64Url(new Uint8Array(32))),
		],
		["no wraps", (a) => (a.wraps = [])],
		[
			"a duplicated wrap",
			(a) => (a.wraps as unknown[]).push((a.wraps as unknown[])[0]),
		],
		[
			"a private key wrap that opens to another key",
			(a, _sent, ak) => {
				wrapItem(a, "private-key").wrapped = toBase64Url(
					wrapKey(p, ak, "private-key", USER_ID, p.randomBytes(32)),
				);
			},
		],
		[
			"a collection key wrap bound to another key id",
			(a, _sent, ak) => {
				wrapItem(a, "collection-key").wrapped = toBase64Url(
					wrapKey(p, ak, "collection-key", "ff".repeat(16), p.randomBytes(32)),
				);
			},
		],
		...(["ak-password", "private-key", "collection-key"] as const).flatMap(
			(role): [string, (a: Answer) => void][] => [
				[
					`a changed ${role} wrap`,
					(a) => {
						const w = wrapItem(a, role);
						const bytes = fromBase64Url(w.wrapped as string) as Uint8Array;
						bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1;
						w.wrapped = toBase64Url(bytes);
					},
				],
				[
					`no ${role} wrap`,
					(a) => {
						a.wraps = (a.wraps as Answer[]).filter((x) => x.role !== role);
					},
				],
			],
		),
	];

	it.each(spoiled)(
		"is a final error when the server answers %s",
		async (_n, spoil) => {
			const s = setup({ spoil });
			const draft = await s.callbacks.makeKeys();
			const error = await s.callbacks.save(draft, INPUT).then(
				() => null,
				(e: unknown) => e,
			);
			expect(failureCode(error)).toBe("checkFailed");
			expect(isFinalFailure(failureCode(error))).toBe(true);
		},
	);

	it("is a final error when keys/open answers something that is not a key set", async () => {
		for (const open of [async () => null, async () => "text"]) {
			const s = setup({ open });
			const draft = await s.callbacks.makeKeys();
			await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
		}
	});

	it("is final when keys/open refuses the new sign-in secret or says the keys changed", async () => {
		for (const code of [
			"wrongPassword",
			"conflict",
			"notOffered",
			"failed",
		] as const) {
			const s = setup({
				open: async () => {
					throw new KeyFlowError(code);
				},
			});
			const draft = await s.callbacks.makeKeys();
			await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
		}
	});

	it("is not final when the read-back never got an answer: saving again reads back and sends nothing", async () => {
		let reached = false;
		const s = setup();
		const open = s.ports.open.getMockImplementation() as EnablePorts["open"];
		s.ports.open.mockImplementation(async (body) => {
			if (!reached) throw new KeyFlowError("unavailable");
			return open(body);
		});
		const draft = await s.callbacks.makeKeys();
		const first = await s.callbacks.save(draft, INPUT).then(
			() => null,
			(e: unknown) => e,
		);
		expect(failureCode(first)).toBe("unreachable");
		expect(isFinalFailure(failureCode(first))).toBe(false);
		s.ports.open.mockImplementationOnce(async () => {
			throw new KeyFlowError("rateLimited");
		});
		await failsWith(s.callbacks.save(draft, INPUT), "tooMany");
		reached = true;
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
		expect(s.ports.open).toHaveBeenCalledTimes(3);
		// The record was written once, on the first pass.
		expect(s.ports.records.keys.set).toHaveBeenCalledTimes(1);
	});

	it("is final when the keys are gone from a server that accepted them", async () => {
		const s = setup({
			open: async () => {
				throw new KeyFlowError("notFound");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
	});
});

describe("a send whose answer was lost", () => {
	const twice = async () => {
		let n = 0;
		const s = setup({
			enable: async (body, key) => {
				// The first send commits and then the answer is lost.
				if (n++ === 0) {
					s.commit(body, key);
					throw new KeyFlowError("unavailable");
				}
				s.commit(body, key);
			},
		});
		return s;
	};

	it("A: saving again reads the committed keys back and is done, without sending again", async () => {
		const s = await twice();
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
		expect(s.ports.records.keys.set).toHaveBeenCalledTimes(1);
	});

	it("B: a retyped code after a lost answer is never sent under the key of the first body", async () => {
		const s = await twice();
		const draft = await s.callbacks.makeKeys();
		await failsWith(
			s.callbacks.save(draft, {
				...INPUT,
				current: "old password 1",
				code: "111111",
			}),
			"unreachable",
		);
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: "222222",
		});
		expect(s.sent).toHaveLength(1);
		expect(s.sent[0]?.body.totpCode).toBe("111111");
	});

	it("C: a server failure after the commit (a gateway 502) is read back, so a retyped code is never sent under the used key", async () => {
		let n = 0;
		const s = setup({
			enable: async (body, key) => {
				s.commit(body, key);
				if (n++ === 0) throw new KeyFlowError("serverError");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(
			s.callbacks.save(draft, {
				...INPUT,
				current: "old password 1",
				code: "111111",
			}),
			"failed",
		);
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: "222222",
		});
		expect(s.sent).toHaveLength(1);
		expect(s.ports.records.keys.set).toHaveBeenCalledTimes(1);
	});

	it("reads a reused key back only when an earlier send of the draft may have committed", async () => {
		const first = setup({
			enable: async () => {
				throw new KeyFlowError("keyReused");
			},
		});
		const d1 = await first.callbacks.makeKeys();
		await failsWith(first.callbacks.save(d1, INPUT), "failed");
		await failsWith(first.callbacks.save(d1, INPUT), "failed");
		expect(first.ports.enable).toHaveBeenCalledTimes(2);
		expect(first.ports.open).not.toHaveBeenCalled();

		let n = 0;
		const later = setup({
			enable: async (body, key) => {
				// Never delivered, then committed under a second key whose answer says the key was used.
				if (n++ === 0) throw new KeyFlowError("unavailable");
				later.commit(body, key);
				throw new KeyFlowError("keyReused");
			},
		});
		const d2 = await later.callbacks.makeKeys();
		await failsWith(later.callbacks.save(d2, INPUT), "unreachable");
		await failsWith(later.callbacks.save(d2, INPUT), "failed");
		await later.callbacks.save(d2, INPUT);
		expect(later.ports.enable).toHaveBeenCalledTimes(2);
	});

	it("sends again under a new key when the read-back finds no keys", async () => {
		let n = 0;
		const s = setup({
			enable: async (body, key) => {
				if (n++ === 0) {
					// Never delivered: nothing was stored.
					s.sent.push({ body, key });
					throw new KeyFlowError("unavailable");
				}
				s.commit(body, key);
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: "222222",
		});
		expect(s.sent.map((x) => x.key)).toEqual(["key-1", "key-2"]);
		expect(s.sent[1]?.body.totpCode).toBe("222222");
	});

	it("keeps asking, and sends nothing, when the read-back meets a server failure too", async () => {
		const s = setup({
			enable: async () => {
				throw new KeyFlowError("serverError");
			},
			open: async () => {
				throw new KeyFlowError("serverError");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("keeps asking, and sends nothing, while the read-back cannot be made", async () => {
		const s = setup({
			enable: async () => {
				throw new KeyFlowError("unavailable");
			},
			open: async () => {
				throw new KeyFlowError("unavailable");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
		expect(s.ports.open).toHaveBeenCalledTimes(2);
	});

	it("is final when keys are there but are not the ones sent", async () => {
		let n = 0;
		const s = setup({
			enable: async () => {
				if (n++ === 0) throw new KeyFlowError("unavailable");
			},
			open: async () => {
				// Some other set of keys answers to this sign-in secret.
				throw new KeyFlowError("wrongPassword");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		await failsWith(s.callbacks.save(draft, INPUT), "checkFailed");
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});

	it("reads a conflict back only when an earlier send of the draft may have committed", async () => {
		const first = setup({
			enable: async () => {
				throw new KeyFlowError("conflict");
			},
		});
		const d1 = await first.callbacks.makeKeys();
		await failsWith(first.callbacks.save(d1, INPUT), "failed");
		await failsWith(first.callbacks.save(d1, INPUT), "failed");
		// A conflict on a first send stored nothing of ours: the next try sends again.
		expect(first.ports.enable).toHaveBeenCalledTimes(2);
		expect(first.ports.open).not.toHaveBeenCalled();

		let n = 0;
		const later = setup({
			enable: async (body, key) => {
				if (n++ === 0) throw new KeyFlowError("unavailable");
				later.commit(body, key);
				throw new KeyFlowError("conflict");
			},
		});
		const d2 = await later.callbacks.makeKeys();
		await failsWith(later.callbacks.save(d2, INPUT), "unreachable");
		await failsWith(later.callbacks.save(d2, INPUT), "failed");
		// The conflict after an earlier send: the next save reads back (keys match) and is done.
		await later.callbacks.save(d2, INPUT);
		expect(later.ports.enable).toHaveBeenCalledTimes(2);
	});
});

describe("a device that knows the account is keyed", () => {
	it("sends nothing when it holds the record of the keys", async () => {
		const s = setup();
		s.ports.records.state.keys = NOW.salt;
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "answerRefused");
		expect(s.ports.enable).not.toHaveBeenCalled();
		expect(s.ports.signIn).not.toHaveBeenCalled();
	});

	it("sends nothing when the record cannot be read (fails closed)", async () => {
		const s = setup();
		s.ports.records.keys.get.mockRejectedValue(new Error("storage"));
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		expect(s.ports.enable).not.toHaveBeenCalled();
	});

	it("looks at the record before every send, including the one after a lost answer", async () => {
		const s = setup({
			enable: async () => {
				throw new KeyFlowError("unavailable");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(s.ports.records.keys.get).toHaveBeenCalledTimes(1);
		s.ports.records.state.keys = NOW.salt;
		s.ports.open.mockRejectedValue(new KeyFlowError("notFound"));
		await failsWith(s.callbacks.save(draft, INPUT), "answerRefused");
		expect(s.ports.enable).toHaveBeenCalledTimes(1);
	});
});

describe("an account that is seen on Argon2id and has no keys", () => {
	it("turns on: only the record of the keys refuses, not the one of the sign-in", async () => {
		const s = setup();
		s.ports.records.state.seen = true;
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(s.ports.records.state.keys).toBe(s.sent[0]?.body.kdf.salt);
	});

	it("turns on from a device with the old kind of record, which says nothing", async () => {
		const s = setup();
		s.ports.records.state.keys = "1";
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, INPUT);
		expect(s.sent).toHaveLength(1);
	});
});

describe("an account that has not moved", () => {
	it("is refused by name before anything is sent, and the same draft saves once it has", async () => {
		const s = setup();
		s.ports.prelogin.mockResolvedValueOnce({
			body: { signIn: "old", kdf: null },
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "notMoved");
		expect(s.ports.enable).not.toHaveBeenCalled();
		expect(s.ports.signIn).not.toHaveBeenCalled();
		await s.callbacks.save(draft, INPUT);
		expect(s.sent).toHaveLength(1);
	});
});

describe("an old session", () => {
	const stale =
		(s: () => ReturnType<typeof setup>, n = { v: 0 }): EnablePorts["enable"] =>
		async (body, key) => {
			if (n.v++ === 0) throw new KeyFlowError("sessionNotFresh");
			s().commit(body, key);
		};
	const error = (
		kind: Extract<EnableSignInStep, { status: "error" }>["kind"],
	): EnableSignInStep => ({ status: "error", kind });
	let current: ReturnType<typeof setup>;
	/** A server whose first send finds the session too old. */
	const withStale = (over: Parameters<typeof setup>[0]) => {
		current = setup({ enable: stale(() => current), ...over });
		return current;
	};

	it("signs in again with the secret, not what was typed, and sends the same request again", async () => {
		const s = withStale({});
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: null,
		});
		expect(s.ports.signIn.mock.calls).toEqual([[secret], [secret]]);
		expect(s.ports.verifyCode).not.toHaveBeenCalled();
		expect(s.ports.enable).toHaveBeenCalledTimes(2);
		const [a, b] = s.ports.enable.mock.calls;
		expect(b).toEqual(a);
	});

	it("asks for the code next when the account has two-factor", async () => {
		const s = withStale({
			signIn: async () => ({ status: "twoFactor" }),
		});
		const draft = await s.callbacks.makeKeys();
		await s.callbacks.save(draft, {
			...INPUT,
			current: "old password 1",
			code: "123456",
		});
		expect(s.ports.verifyCode).toHaveBeenCalledWith("123456");
	});

	it.each([
		["a rejected password", error("rejected"), undefined, "wrongPassword"],
		["a rate limit", error("rateLimited"), undefined, "tooMany"],
		["an hour's limit", error("triesSpent"), undefined, "triesSpent"],
		["no answer", error("unreachable"), undefined, "unreachable"],
		["anything else", error("other"), undefined, "failed"],
		[
			"a rejected code",
			{ status: "twoFactor" } as EnableSignInStep,
			error("rejected"),
			"wrongCode",
		],
		[
			"a code step that asks for a code again",
			{ status: "twoFactor" } as EnableSignInStep,
			{ status: "twoFactor" } as EnableSignInStep,
			"failed",
		],
	])(
		"words %s while signing in, and sends nothing: %#",
		async (_n, first, then, expected) => {
			const s = setup({
				signIn: async () => first,
				verifyCode: async () => then ?? { status: "signedIn" },
			});
			const draft = await s.callbacks.makeKeys();
			await failsWith(
				s.callbacks.save(draft, {
					...INPUT,
					current: "old password 1",
					code: "123456",
				}),
				expected,
			);
			expect(s.ports.enable).not.toHaveBeenCalled();
			expect(s.ports.open).not.toHaveBeenCalled();
		},
	);

	it("gives up after one sign-in when the session is still too old", async () => {
		const s = setup({
			enable: async () => {
				throw new KeyFlowError("sessionNotFresh");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		// The proof, and once more for the session.
		expect(s.ports.signIn).toHaveBeenCalledTimes(2);
		expect(s.ports.enable).toHaveBeenCalledTimes(2);
	});
});

describe("the words a failure gets", () => {
	const table: [KeyFlowCode, string][] = [
		["wrongPassword", "wrongPassword"],
		["wrongCode", "wrongCode"],
		["rateLimited", "tooMany"],
		["notOffered", "notOffered"],
		["readBackFailed", "checkFailed"],
		["unavailable", "unreachable"],
		["conflict", "failed"],
		["failed", "failed"],
		["malformed", "failed"],
		["notFound", "failed"],
		["serverError", "failed"],
		["keyReused", "failed"],
		["unreadable", "deviceRecordNotSaved"],
		["notMoved", "notMoved"],
		["serverTooOld", "serverTooOld"],
		["downgrade", "answerRefused"],
		["passwordFixed", "passwordFixed"],
		["triesSpent", "triesSpent"],
		["params", "answerRefused"],
	];
	it.each(table)("%s reads as %s", async (code, expected) => {
		const s = setup({
			enable: async () => {
				throw new KeyFlowError(code);
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), expected);
	});

	it("reads anything that is not a flow error as failed, and every code has a line", async () => {
		const s = setup({
			enable: async () => {
				throw new TypeError("boom");
			},
		});
		const draft = await s.callbacks.makeKeys();
		await failsWith(s.callbacks.save(draft, INPUT), "failed");
		for (const [, line] of table) expect(FAILURE_CODES).toContain(line);
	});
});

describe("the draft's keys through the sheet's lifecycle", () => {
	// The sheet's own controller drives the callbacks, as it does on screen:
	// the account key stays until the device has it, and every exit wipes it.
	const sheet = () => {
		const s = setup({
			spoil: (a) => (a.recoveryWrapDigest = null),
		});
		const life = createEnableLifecycle({ reset: () => {} });
		return { s, life };
	};
	const made = async (
		s: ReturnType<typeof setup>,
		life: ReturnType<typeof sheet>["life"],
	) => {
		const out = await life.makeDraft(() => s.callbacks.makeKeys());
		if (out.status !== "done") throw new Error("no draft");
		return out.value;
	};
	const alive = (s: ReturnType<typeof setup>) =>
		s.accountKey().some((x) => x !== 0);

	it("wipes them when the save failed for good and the sheet then closes", async () => {
		const { s, life } = sheet();
		const draft = await made(s, life);
		const out = await life.run(() => s.callbacks.save(draft, INPUT));
		expect(out.status).toBe("failed");
		expect(alive(s)).toBe(true);
		life.closed();
		expect(alive(s)).toBe(false);
	});

	it("wipes them when the sheet unmounts", async () => {
		const gone = setup();
		const life = createEnableLifecycle({ reset: () => {} });
		await made(gone, life);
		life.unmounted();
		expect(alive(gone)).toBe(false);
	});
});

describe("whether the server may hold a draft's keys", () => {
	it("not before a send, nor after one that was surely refused", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		expect(draft.mayBeStored()).toBe(false);
		await failsWith(
			s.callbacks.save(draft, {
				...INPUT,
				current: "new password 1A",
				code: null,
			}),
			"samePassword",
		);
		s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongPassword"));
		await failsWith(s.callbacks.save(draft, INPUT), "wrongPassword");
		expect(draft.mayBeStored()).toBe(false);
		await s.callbacks.save(draft, INPUT);
		expect(draft.mayBeStored()).toBe(true);
	});

	it("while a send has no answer yet, and after one that never came, also once no keys were found or a later one was refused", async () => {
		const s = setup();
		const draft = await s.callbacks.makeKeys();
		let during: boolean | undefined;
		s.ports.enable.mockImplementationOnce(async () => {
			during = draft.mayBeStored();
			throw new KeyFlowError("unavailable");
		});
		await failsWith(s.callbacks.save(draft, INPUT), "unreachable");
		expect(during).toBe(true);
		expect(draft.mayBeStored()).toBe(true);
		// The read-back finds none, and the next send is refused: the first may still land.
		s.ports.enable.mockRejectedValueOnce(new KeyFlowError("wrongPassword"));
		await failsWith(s.callbacks.save(draft, INPUT), "wrongPassword");
		expect(draft.mayBeStored()).toBe(true);
	});
});
