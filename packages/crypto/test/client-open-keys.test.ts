// Opening an account's keys on a device (src/client/open-keys.ts) and the
// flows that hand them over, against a small server that holds what enable
// sent. The account is made by the real enable step with the default Argon2id
// parameters, so every wrap here is one a server would store.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ARGON2_DEFAULT,
	fromBase64Url,
	fromHex,
	type Primitives,
	toBase64Url,
	toHex,
	unwrapKey,
	wrapKey,
} from "../src";
import {
	type AccountKeys,
	createEnableCallbacks,
	type EnableBody,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	openAccountKeys,
	openKeysWith,
	openKeysWithPassword,
	type PasswordUnlock,
	prepareEnable,
	prepareNewRecoveryKey,
	rotatePassword,
	signInSecretFor,
	wipeAccountKeys,
} from "../src/client";
import { createWebPrimitives } from "../src/web";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const USER = "0b1f2e3d-4c5b-4a69-8877-665544332211";
const PASSWORD = "Old passphrase 1";
const NEXT = "New passphrase 2";
const CREATED = "2026-12-24T10:00:00.000Z";

let p: Primitives;
let body: EnableBody;
let accountKey: Uint8Array;
let collection: { id: string; key: Uint8Array };
const argon2id = vi.fn();

beforeAll(async () => {
	const real = await createWebPrimitives();
	argon2id.mockImplementation(real.argon2id);
	p = { ...real, argon2id: argon2id as Primitives["argon2id"] };
	const made = await prepareEnable(
		{ primitives: async () => p },
		{ userId: USER, password: PASSWORD },
		{ params: ARGON2_DEFAULT },
	);
	body = made.body;
	made.wipe();
	// The expected keys, opened here step by step from the sent wraps.
	const wrapped = (role: string) => {
		const w = body.wraps.find((x) => x.role === role);
		if (!w) throw new Error(`no ${role}`);
		return { id: w.targetId, bytes: fromBase64Url(w.wrapped) as Uint8Array };
	};
	const { deriveMasterKey, masterSubkeys } = await import("../src");
	const { wrapKey: opener } = masterSubkeys(
		p,
		deriveMasterKey(
			p,
			PASSWORD,
			fromBase64Url(body.kdf.salt) as Uint8Array,
			body.kdf,
		),
	);
	const ak = wrapped("ak-password");
	accountKey = unwrapKey(p, opener, "ak-password", USER, ak.bytes);
	const ck = wrapped("collection-key");
	collection = {
		id: ck.id,
		key: unwrapKey(p, accountKey, "collection-key", ck.id, ck.bytes),
	};
});
beforeEach(() => {
	argon2id.mockClear();
});

type Wrap = { role: string; targetId: string; wrapped: string };
type Answer = {
	version: number;
	createdAt: string;
	kdf: Kdf;
	publicKey: string;
	wraps: Wrap[];
};
const answer = (over: Partial<Answer> = {}): Answer => ({
	version: 1,
	createdAt: CREATED,
	kdf: body.kdf,
	publicKey: body.publicKey,
	// The recovery wrap never leaves through this route.
	wraps: body.wraps.filter((w) => w.role !== "ak-recovery"),
	...over,
});
const swapped = (role: string, change: Partial<Wrap>) =>
	answer({
		wraps: answer().wraps.map((w) =>
			w.role === role ? { ...w, ...change } : w,
		),
	});

const openAs = (given: () => unknown) =>
	vi.fn(async ({ authKey }: { authKey: string }) => {
		if (authKey !== body.authKey) throw new KeyFlowError("wrongPassword");
		return given();
	});
const ports = (
	given: () => unknown = () => answer(),
	kdf: Kdf | null = body.kdf,
) => ({
	primitives: async () => p,
	lookup: async () => ({ body: { kdf } }),
	lookupRoute: "prelogin" as const,
	record: { has: async () => false, set: async () => {} },
	open: openAs(given),
});

const codeOf = (run: Promise<unknown>) =>
	run.then(
		() => "none",
		(e: unknown) => (e instanceof KeyFlowError ? e.code : `other ${String(e)}`),
	);
const expectKeys = (keys: AccountKeys | undefined) => {
	expect(keys?.createdAt).toBe(CREATED);
	expect(toHex(keys?.accountKey ?? new Uint8Array())).toBe(toHex(accountKey));
	expect(
		keys?.collectionKeys.map((k) => [toHex(k.keyId), toHex(k.key)]),
	).toEqual([[collection.id, toHex(collection.key)]]);
};

describe("P07: a password opens the account's keys", () => {
	it("gives the account key and the collection keys for one Argon2id run", async () => {
		const keys = await openKeysWithPassword(ports(), {
			userId: USER,
			password: PASSWORD,
		});
		expectKeys(keys);
		expect(argon2id).toHaveBeenCalledTimes(1);
	});

	it("says wrongPassword for a wrong password and downgrade when the server says there are no keys", async () => {
		const input = { userId: USER, password: "Wrong passphrase 3" };
		expect(await codeOf(openKeysWithPassword(ports(), input))).toBe(
			"wrongPassword",
		);
		expect(
			await codeOf(openKeysWithPassword(ports(undefined, null), input)),
		).toBe("downgrade");
	});

	it("reuses a sign-in's derivation: one run gives the secret and the keys, and a wiped one opens nothing", async () => {
		const kept: PasswordUnlock[] = [];
		const at = ports();
		const secret = await signInSecretFor(at as FlowPorts, PASSWORD, (u) => {
			kept.push(u);
		});
		expect(secret).toBe(body.authKey);
		const unlock = kept[0] as PasswordUnlock;
		expectKeys(await openKeysWith(at, unlock, USER));
		expect(argon2id).toHaveBeenCalledTimes(1);
		unlock.wipe();
		expect([...unlock.wrapKey].every((b) => b === 0)).toBe(true);
		expect(await codeOf(openKeysWith(at, unlock, USER))).toBe("malformed");
	});

	it("refuses an answer made for other derivation values", async () => {
		const other = { ...body.kdf, passes: body.kdf.passes + 1 };
		expect(
			await codeOf(
				openKeysWithPassword(
					ports(() => answer({ kdf: other })),
					{ userId: USER, password: PASSWORD },
				),
			),
		).toBe("conflict");
	});
});

describe("P07: a key set that does not hold together is refused", () => {
	const open = (given: unknown) => {
		try {
			openAccountKeys(p, { userId: USER, accountKey, answer: given });
		} catch (e) {
			return (e as KeyFlowError).code;
		}
		return "none";
	};

	it("refuses a public key that does not belong to the private key", () => {
		expect(open(answer())).toBe("none");
		const { publicKey } = p.boxKeypair();
		expect(open(answer({ publicKey: toBase64Url(publicKey) }))).toBe(
			"malformed",
		);
	});

	it("refuses a collection key wrap under another id, made with another key, or named by no key id", () => {
		const other = p.randomBytes(16);
		expect(open(swapped("collection-key", { targetId: toHex(other) }))).toBe(
			"malformed",
		);
		const foreign = wrapKey(
			p,
			p.randomBytes(32),
			"collection-key",
			collection.id,
			p.randomBytes(32),
		);
		expect(
			open(swapped("collection-key", { wrapped: toBase64Url(foreign) })),
		).toBe("malformed");
		// Sealed under the right key for a target that is no key id: only the
		// pattern check stops it, or the id would decode to the wrong bytes.
		const badId = wrapKey(
			p,
			accountKey,
			"collection-key",
			"abcd",
			collection.key,
		);
		expect(
			open(
				swapped("collection-key", {
					targetId: "abcd",
					wrapped: toBase64Url(badId),
				}),
			),
		).toBe("malformed");
	});

	it("refuses an answer with no collection key, or one that does not say when the set was made", () => {
		expect(
			open(
				answer({
					wraps: answer().wraps.filter((w) => w.role !== "collection-key"),
				}),
			),
		).toBe("unavailable");
		expect(open(answer({ createdAt: "soon" }))).toBe("unavailable");
	});
});

describe("a flow that holds the account key hands the keys over", () => {
	it("a password change opens them with the new secret after the commit, with no extra Argon2id run", async () => {
		const adopted: AccountKeys[] = [];
		const events: string[] = [];
		let newSecret = "";
		let kdf = body.kdf;
		let wrapped = body.wraps.find((w) => w.role === "ak-password")?.wrapped;
		const run = (
			fill: boolean,
			adopt = async (k: AccountKeys) => void adopted.push(k),
		) =>
			rotatePassword(
				{
					...ports(),
					lookupRoute: "keys",
					begin: async () => ({
						version: 1,
						kdf: body.kdf,
						wrappedAccountKey: wrapped,
					}),
					commit: async (sent) => {
						events.push("commit");
						newSecret = sent.newAuthKey;
						kdf = sent.kdf;
					},
					newKey: () => "k",
					...(fill
						? {
								fill: {
									open: async ({ authKey }) => {
										events.push("open");
										expect(authKey).toBe(newSecret);
										return answer({ version: 2, kdf });
									},
									adopt,
								},
							}
						: {}),
				},
				{ userId: USER, current: PASSWORD, next: NEXT },
				{ newParams: ARGON2_DEFAULT },
			);
		await run(false);
		const plainRuns = argon2id.mock.calls.length;
		expect(events).toEqual(["commit"]);
		await run(true);
		expect(events).toEqual(["commit", "commit", "open"]);
		expect(argon2id.mock.calls.length).toBe(plainRuns * 2);
		expectKeys(adopted[0]);
		// A holder that fails never turns a finished change into an error.
		wrapped = body.wraps.find((w) => w.role === "ak-password")?.wrapped;
		await expect(
			run(true, async () => {
				throw new Error("full");
			}),
		).resolves.toBeUndefined();
	});

	it("Make new key hands over what it opened", async () => {
		const adopted: AccountKeys[] = [];
		const at = ports();
		await prepareNewRecoveryKey(
			{ ...at, lookupRoute: "keys", adopt: async (k) => void adopted.push(k) },
			{ userId: USER, password: PASSWORD },
		);
		expectKeys(adopted[0]);
		expect(at.open).toHaveBeenCalledTimes(1);
	});

	it("enabling hands over only keys the server read back", async () => {
		const adopted: AccountKeys[] = [];
		let stored: EnableBody | null = null;
		let spoil = true;
		const { recoveryWrapDigest } = await import("../src");
		const calls = createEnableCallbacks(
			{
				primitives: async () => p,
				userId: USER,
				record: { has: async () => false, set: async () => {} },
				enable: async (sent) => {
					stored = sent;
				},
				open: async () => {
					if (!stored) throw new KeyFlowError("notFound");
					const rec = stored.wraps.find((w) => w.role === "ak-recovery");
					return {
						version: 1,
						createdAt: CREATED,
						kdf: stored.kdf,
						publicKey: spoil ? body.publicKey : stored.publicKey,
						wraps: stored.wraps.filter((w) => w.role !== "ak-recovery"),
						recoveryWrapDigest: toBase64Url(
							recoveryWrapDigest(
								p,
								fromBase64Url(rec?.wrapped ?? "") as Uint8Array,
							),
						),
					};
				},
				signIn: async () => ({ status: "signedIn" }),
				verifyCode: async () => ({ status: "signedIn" }),
				newKey: () => "k",
				adopt: async (k) => void adopted.push(k),
			},
			{ params: ARGON2_DEFAULT },
		);
		const draft = await calls.makeKeys(NEXT);
		const typed = { password: PASSWORD, code: null };
		await expect(calls.save(draft, typed)).rejects.toThrow();
		expect(adopted).toEqual([]);
		spoil = false;
		await calls.save(draft, typed);
		expect(adopted).toHaveLength(1);
		const sent = stored as unknown as EnableBody;
		expect(
			toHex(adopted[0]?.collectionKeys[0]?.keyId ?? new Uint8Array()),
		).toBe(sent.wraps.find((w) => w.role === "collection-key")?.targetId);
		// The holder's copy outlives the sheet's wipe.
		draft.wipe();
		expect(adopted[0]?.accountKey.some((b) => b !== 0)).toBe(true);
	});
});

describe("nothing derived or opened outlives its use", () => {
	/** The primitives, remembering every key they hand out. */
	function watched() {
		const made: Uint8Array[] = [];
		const track = (b: Uint8Array) => {
			made.push(b);
			return b;
		};
		const q: Primitives = {
			...p,
			argon2id: (...a) => track(p.argon2id(...a)),
			kdfDerive: (...a) => track(p.kdfDerive(...a)),
			aeadDecrypt: (...a) => track(p.aeadDecrypt(...a)),
		};
		const left = () => made.filter((b) => b.some((x) => x !== 0)).length;
		return { q, made, left };
	}
	const input = { userId: USER, password: PASSWORD };

	it("an unlock leaves only the keys it returns", async () => {
		const w = watched();
		const keys = await openKeysWithPassword(
			{ ...ports(), primitives: async () => w.q },
			input,
		);
		expect(w.made.length).toBeGreaterThan(4);
		wipeAccountKeys(keys);
		expect(w.left()).toBe(0);
	});

	it("a refused key set leaves nothing, the collection keys opened before the bad one included", async () => {
		const w = watched();
		const good = answer().wraps;
		const bad = { role: "collection-key", targetId: "abcd", wrapped: "AAAA" };
		const at = {
			...ports(() => answer({ wraps: [...good, bad] })),
			primitives: async () => w.q,
		};
		expect(await codeOf(openKeysWithPassword(at, input))).toBe("malformed");
		expect(w.left()).toBe(0);
	});

	it("a sign-in secret asked for without the rest leaves nothing, and so does one whose record cannot be written", async () => {
		const w = watched();
		const at = { ...ports(), primitives: async () => w.q };
		expect(await signInSecretFor(at, PASSWORD)).toBe(body.authKey);
		expect(w.left()).toBe(0);
		const keep = vi.fn();
		const record = {
			has: async () => false,
			set: async () => {
				throw new Error("full");
			},
		};
		expect(
			await codeOf(signInSecretFor({ ...at, record }, PASSWORD, keep)),
		).toBe("unreadable");
		expect(keep).not.toHaveBeenCalled();
		expect(w.made).toHaveLength(6);
		expect(w.left()).toBe(0);
	});
});

it("wiping the keys zeroes the account key and every collection key", () => {
	const keys = openAccountKeys(p, {
		userId: USER,
		accountKey,
		answer: answer(),
	});
	wipeAccountKeys(keys);
	expect(
		[keys.accountKey, ...keys.collectionKeys.map((k) => k.key)].every((b) =>
			b.every((x) => x === 0),
		),
	).toBe(true);
	expect(accountKey.some((b) => b !== 0)).toBe(true);
	expect(fromHex(collection.id)).toHaveLength(16);
});
