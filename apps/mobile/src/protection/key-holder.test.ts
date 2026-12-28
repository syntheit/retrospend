// The phone's keys over a map for the keystore (a new slot over the same map
// is an app restart) and a small keys server holding a real key set, made by
// the shared enable step with the default Argon2id parameters. Jest cannot load
// the native module, so react-native-libsodium is libsodium.js (same API).
import {
	ARGON2_DEFAULT,
	fromBase64Url,
	openRecord,
	type Primitives,
	sealRecord,
	toBase64Url,
	toHex,
} from "@retrospend/crypto";
import {
	type AccountKeys,
	type EnableBody,
	type KeyFlowError,
	type PasswordUnlock,
	prepareKeys,
	signInSecretFor,
} from "@retrospend/crypto/client";
import { loadWebSodium } from "@retrospend/crypto/web";

jest.mock("@retrospend/api-contract", () =>
	jest.requireActual(
		"../../../../packages/api-contract/src/account/password-rules",
	),
);
jest.mock("@/lib/secure-store", () => ({ secureStore: {} }));

type Protection = import("./state").Protection;
type Module = typeof import("./key-holder");
let h: Module;
let real: Primitives;
let p: Primitives;
const argon2id = jest.fn();
let body: EnableBody;
/** Another key set the same password opens. */
let otherBody: EnableBody;

jest.setTimeout(120_000);

const ANA = { baseUrl: "https://money.example.test", userId: "u-ana" };
const BO = { baseUrl: "https://money.example.test", userId: "u-bo" };
const PASSWORD = "Old passphrase 1";
const MADE = "2026-12-24T10:00:00.000Z";
const MADE_AGAIN = "2026-12-25T10:00:00.000Z";

beforeAll(async () => {
	const sodium = await loadWebSodium();
	jest.doMock("react-native-libsodium", () => ({ ...sodium }));
	h = require("./key-holder") as Module;
	real = await require("@/crypto/native").getPrimitives();
	argon2id.mockImplementation(real.argon2id);
	p = { ...real, argon2id: argon2id as unknown as Primitives["argon2id"] };
	const enable = async () => {
		const made = await prepareKeys(
			{ primitives: async () => p },
			{ userId: ANA.userId },
			{ params: ARGON2_DEFAULT },
		);
		const { body } = await made.withPassword(PASSWORD);
		made.wipe();
		return body;
	};
	body = await enable();
	otherBody = await enable();
});
beforeEach(() => {
	argon2id.mockClear();
});

const refusal = (status: number, code: string) =>
	Object.assign(new Error("x"), { status, code });

/** The keys routes: what the account's key set answers. */
function server() {
	const at = {
		createdAt: MADE,
		gone: false,
		body,
		publicKey: null as string | null,
	};
	const keys = jest.fn(async () => {
		if (at.gone) throw refusal(404, "not_found");
		return { createdAt: at.createdAt, version: 1, kdf: at.body.kdf };
	});
	const openKeys = jest.fn(async ({ authKey }: { authKey: string }) => {
		if (authKey !== at.body.authKey) throw refusal(400, "wrong_password");
		return {
			createdAt: at.createdAt,
			version: 1,
			kdf: at.body.kdf,
			publicKey: at.publicKey ?? at.body.publicKey,
			wraps: at.body.wraps.filter((w) => w.role !== "ak-recovery"),
		};
	});
	return { at, keys, openKeys, api: { keys, openKeys } as never };
}

/** One phone: its keystore, and a slot per app start. */
function phone() {
	const items = new Map<string, string>();
	const fail = { read: false, write: false };
	const store = {
		getItemAsync: jest.fn(async (k: string) => {
			if (fail.read) throw new Error("User interaction is not allowed");
			return items.get(k) ?? null;
		}),
		setItemAsync: async (k: string, v: string) => {
			if (fail.write) throw new Error("full");
			items.set(k, v);
		},
		deleteItemAsync: async (k: string) => {
			items.delete(k);
		},
	};
	const says = { protection: "unprotected" as Protection };
	const start = () =>
		new h.KeySlot({
			store,
			protection: async () => says.protection,
			primitives: async () => p,
			paint: async () => undefined,
		});
	return { items, fail, store, start, says };
}

/** A phone whose app is signed in as Ana and holds her keys. */
async function unlocked() {
	const ph = phone();
	const s = server();
	const slot = ph.start();
	await slot.keepOnly(h.idOf(ANA));
	const ana = h.keyHolderFor(ANA, slot);
	await ana.unlock(PASSWORD, s.api);
	return { ...ph, s, slot, ana };
}

const CTX = {
	userId: ANA.userId,
	collectionId: "c1",
	entity: 1,
	recordId: "r1",
	version: 1,
};
const zeroed = (bytes: Uint8Array) => bytes.every((b) => b === 0);

describe("the keys after a restart", () => {
	it("a record sealed before the app stopped opens after it starts, with no password and no server", async () => {
		const { ana, start, s } = await unlocked();
		const keys = ana.current();
		if (!keys) throw new Error("no keys");
		const sealed = sealRecord(p, keys.sealKey(), CTX, 1, { title: "Coffee" });
		argon2id.mockClear();
		s.keys.mockClear();
		s.openKeys.mockClear();

		const again = h.keyHolderFor(ANA, start());
		expect(again.status()).toBe("unread");
		expect(again.current()).toBeNull();
		expect(await again.load()).toBe("ready");
		const now = again.current();
		if (!now) throw new Error("no keys");
		expect(openRecord(p, now.findKey, CTX, sealed).record).toEqual({
			title: "Coffee",
		});
		expect(toHex(now.accountKey())).toBe(toHex(keys.accountKey()));
		expect(argon2id).not.toHaveBeenCalled();
		expect(s.keys).not.toHaveBeenCalled();
		expect(s.openKeys).not.toHaveBeenCalled();
	});

	it("finds a key by its id and nothing for an id it does not hold", async () => {
		const { ana } = await unlocked();
		const keys = ana.current();
		const seal = keys?.sealKey();
		expect(toHex(seal?.keyId ?? new Uint8Array())).toBe(
			body.wraps.find((w) => w.role === "collection-key")?.targetId,
		);
		expect(keys?.findKey(seal?.keyId.slice() ?? new Uint8Array())).toBe(
			seal?.key,
		);
		expect(keys?.findKey(new Uint8Array(16))).toBeUndefined();
	});

	it("tells keys that cannot be read now from keys that are not here, and keeps them", async () => {
		const { fail, start, items } = await unlocked();
		const again = h.keyHolderFor(ANA, start());
		fail.read = true;
		expect(await again.load()).toBe("unreadable");
		expect(items.size).toBe(1);
		fail.read = false;
		expect(await again.load()).toBe("ready");
		expect(await h.keyHolderFor(ANA, phone().start()).load()).toBe("none");
	});

	it("reads an item it did not write as no keys", async () => {
		const { items, start } = await unlocked();
		const [name, text] = [...items][0] as [string, string];
		const good = JSON.parse(text);
		for (const bad of [
			"{",
			"null",
			JSON.stringify({ ...good, v: 2 }),
			JSON.stringify({ ...good, accountKey: "AAAA" }),
			JSON.stringify({ ...good, collectionKeys: [] }),
			JSON.stringify({
				...good,
				collectionKeys: [["abcd", good.collectionKeys[0][1]]],
			}),
		]) {
			items.set(name, bad);
			expect(await h.keyHolderFor(ANA, start()).load()).toBe("none");
		}
	});

	it("names no account in the keystore", async () => {
		const { items } = await unlocked();
		expect(JSON.stringify([...items])).not.toContain(ANA.userId);
		expect(JSON.stringify([...items])).not.toContain("money.example");
	});

	it("keeps the keys for this run when they cannot be stored, and leaves no older set behind", async () => {
		const { ana, fail, items, s, start } = await unlocked();
		fail.write = true;
		await ana.unlock(PASSWORD, s.api);
		expect(ana.status()).toBe("ready");
		expect(items.size).toBe(0);
		expect(await h.keyHolderFor(ANA, start()).load()).toBe("none");
	});
});

describe("P07: opening the keys with the password", () => {
	it("costs one Argon2id run and one counted try, and tells who listens", async () => {
		const ph = phone();
		const s = server();
		const slot = ph.start();
		await slot.keepOnly(h.idOf(ANA));
		const ana = h.keyHolderFor(ANA, slot);
		expect(await ana.load()).toBe("none");
		const tell = jest.fn();
		ana.subscribe(tell);
		await ana.unlock(PASSWORD, s.api);
		expect(ana.status()).toBe("ready");
		expect(tell).toHaveBeenCalled();
		expect(argon2id).toHaveBeenCalledTimes(1);
		expect(s.openKeys).toHaveBeenCalledTimes(1);
	});

	it("a wrong password says so and keeps nothing", async () => {
		const ph = phone();
		const slot = ph.start();
		await slot.keepOnly(h.idOf(ANA));
		const ana = h.keyHolderFor(ANA, slot);
		await ana.load();
		await expect(ana.unlock("Wrong 1", server().api)).rejects.toMatchObject({
			code: "wrongPassword",
		});
		expect(ana.status()).toBe("none");
		expect(ph.items.size).toBe(0);
	});

	it("a server with no key set for the account is told apart from any other failure", async () => {
		const s = server();
		const slot = phone().start();
		await slot.keepOnly(h.idOf(ANA));
		const codeOf = () =>
			h
				.keyHolderFor(ANA, slot)
				.unlock(PASSWORD, s.api)
				.catch((e: unknown) => (e as KeyFlowError).code);
		s.at.gone = true;
		expect(await codeOf()).toBe("notFound");
		s.keys.mockRejectedValueOnce(refusal(404, "proxy_page"));
		expect(await codeOf()).toBe("failed");
		s.keys.mockRejectedValueOnce(new Error("Network request failed"));
		expect(await codeOf()).toBe("unavailable");
	});

	it("a public key that does not match the private key is refused", async () => {
		const ph = phone();
		const s = server();
		s.at.publicKey = toBase64Url(real.boxKeypair().publicKey);
		const slot = ph.start();
		await slot.keepOnly(h.idOf(ANA));
		const ana = h.keyHolderFor(ANA, slot);
		const refused = await ana
			.unlock(PASSWORD, s.api)
			.catch((e: unknown) => (e as KeyFlowError).code);
		expect(refused).toBe("malformed");
		expect(ana.current()).toBeNull();
		expect(ph.items.size).toBe(0);
	});

	it("a finished sign-in fills it from its own derivation: one run in all, and the derivation is wiped", async () => {
		const ph = phone();
		const s = server();
		const slot = ph.start();
		await slot.keepOnly(null);
		const kept: PasswordUnlock[] = [];
		const answer = await signInSecretFor(
			{
				primitives: async () => p,
				prelogin: async () => ({ body: { kdf: body.kdf } }),
				records: {
					seen: { has: async () => false, set: async () => undefined },
					keys: {
						get: async () => null,
						set: async () => undefined,
						forget: async () => undefined,
					},
				},
			},
			PASSWORD,
			(u) => kept.push(u),
		);
		expect(answer).toMatchObject({ form: "secret", secret: body.authKey });
		const unlock = kept[0] as PasswordUnlock;
		await slot.openAtSignIn(ANA, unlock, s.api);
		expect(h.keyHolderFor(ANA, slot).status()).toBe("ready");
		expect(argon2id).toHaveBeenCalledTimes(1);
		expect(zeroed(unlock.wrapKey)).toBe(true);
	});

	it("a sign-in whose keys cannot be opened still stands, and its derivation is wiped", async () => {
		const slot = phone().start();
		const unlock: PasswordUnlock = {
			secret: "wrong",
			wrapKey: new Uint8Array(32).fill(7),
			kdf: body.kdf,
			wipe() {
				this.wrapKey.fill(0);
			},
		};
		await expect(
			slot.openAtSignIn(ANA, unlock, server().api),
		).resolves.toBeUndefined();
		expect(h.keyHolderFor(ANA, slot).current()).toBeNull();
		expect(zeroed(unlock.wrapKey)).toBe(true);
	});
});

describe("the proof of a typed password", () => {
	it("is nothing for another account, and is spent by that asking", () => {
		const slot = phone().start();
		slot.proved(ANA, "anas secret");
		expect(slot.takeProof(h.idOf(BO))).toBeNull();
		expect(slot.takeProof(h.idOf(ANA))).toBeNull();
		slot.proved(ANA, "anas secret");
		expect(slot.takeProof(h.idOf(ANA))).toBe("anas secret");
	});
});

describe("the keys go with the session", () => {
	it("P08: nobody signed in (a sign-out, a session the server ended, a reinstall) leaves none in memory or in the keystore", async () => {
		const { ana, slot, items, start } = await unlocked();
		const keys = ana.current();
		const accountKey = keys?.accountKey() as Uint8Array;
		const sealKey = keys?.sealKey().key as Uint8Array;
		const tell = jest.fn();
		ana.subscribe(tell);
		const swept = slot.keepOnly(null);
		// Gone from memory at once, whatever the keystore takes.
		expect(ana.current()).toBeNull();
		await swept;
		expect(zeroed(accountKey)).toBe(true);
		expect(zeroed(sealKey)).toBe(true);
		expect(ana.current()).toBeNull();
		expect(ana.status()).not.toBe("ready");
		expect(tell).toHaveBeenCalled();
		expect(items.size).toBe(0);

		// The Keychain outlives an uninstall: a first start that is signed out
		// finds the earlier install's keys and removes them.
		const left = await unlocked();
		await left.start().keepOnly(null);
		expect(left.items.size).toBe(0);
		expect(await h.keyHolderFor(ANA, start()).load()).toBe("none");
	});

	it("P08: another account signing in removes the first one's, and never reads them", async () => {
		const { slot, items, start, ana } = await unlocked();
		expect(await h.keyHolderFor(BO, start()).load()).toBe("none");
		// A look for another account (a late background task) removes nothing.
		expect(items.size).toBe(1);
		await slot.keepOnly(h.idOf(BO));
		expect(items.size).toBe(0);
		expect(ana.current()).toBeNull();
		const sameIdElsewhere = { ...ANA, baseUrl: "https://other.example.test" };
		const kept = await unlocked();
		expect(await h.keyHolderFor(sameIdElsewhere, kept.start()).load()).toBe(
			"none",
		);
	});

	it("the signed-in account's own stay", async () => {
		const { slot, items, ana } = await unlocked();
		await slot.keepOnly(h.idOf(ANA));
		expect(items.size).toBe(1);
		expect(ana.status()).toBe("ready");
	});

	it("a keystore that cannot be read now is not taken for an empty or foreign one", async () => {
		const { fail, items, start } = await unlocked();
		fail.read = true;
		await start().keepOnly(null);
		expect(items.size).toBe(1);
	});

	it("a wipe takes the password's proof with it", async () => {
		const p = phone();
		const slot = p.start();
		slot.proved(ANA, "typed");
		expect(slot.takeProof(h.idOf(ANA))).toBe("typed");
		slot.proved(ANA, "typed");
		await slot.wipe(null);
		expect(slot.takeProof(h.idOf(ANA))).toBeNull();
	});

	it("keys used after a wipe throw instead of handing out zeros", async () => {
		const { ana } = await unlocked();
		const keys = ana.current();
		await ana.wipe();
		expect(() => keys?.sealKey()).toThrow("wiped");
		expect(() => keys?.accountKey()).toThrow("wiped");
		expect(() => keys?.findKey(new Uint8Array(16))).toThrow("wiped");
	});

	it("P08: an unlock or a hand-over that finishes after the sign-out keeps nothing", async () => {
		const { slot, items, s } = await unlocked();
		const ana = h.keyHolderFor(ANA, slot);
		let answer: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const honest = s.openKeys.getMockImplementation();
		s.openKeys.mockImplementation(async (b) => {
			await gate;
			if (!honest) throw new Error("no answer");
			return honest(b);
		});
		const unlocking = ana.unlock(PASSWORD, s.api);
		await slot.keepOnly(null);
		answer();
		await unlocking;
		expect(ana.current()).toBeNull();
		expect(items.size).toBe(0);

		const late: AccountKeys = {
			createdAt: MADE,
			publicKey: new Uint8Array(32),
			accountKey: new Uint8Array(32).fill(1),
			collectionKeys: [
				{ keyId: new Uint8Array(16), key: new Uint8Array(32).fill(2) },
			],
		};
		await ana.adopt(late);
		expect(items.size).toBe(0);
		expect(zeroed(late.accountKey)).toBe(true);
		expect(zeroed(late.collectionKeys[0]?.key ?? late.accountKey)).toBe(true);
	});

	it("P08: a read under way when the session ends does not bring the keys back", async () => {
		const { start, items } = await unlocked();
		const slot = start();
		const ana = h.keyHolderFor(ANA, slot);
		const reading = ana.load();
		await slot.keepOnly(null);
		await reading;
		expect(ana.current()).toBeNull();
		expect(items.size).toBe(0);
	});

	it("an unprotected account's keys go when the key set changed or is gone; the same set, or no answer, does not", async () => {
		const { ana, slot, items, s } = await unlocked();
		await slot.verify(ANA, s.api);
		// The same instant written another way is the same set.
		s.at.createdAt = "2026-12-24T10:00:00Z";
		await slot.verify(ANA, s.api);
		s.keys.mockRejectedValueOnce(new Error("Network request failed"));
		await slot.verify(ANA, s.api);
		s.keys.mockRejectedValueOnce(refusal(404, "route_missing"));
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("ready");

		s.at.createdAt = MADE_AGAIN;
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("none");
		expect(items.size).toBe(0);

		const other = await unlocked();
		other.s.at.gone = true;
		await other.slot.verify(ANA, other.s.api);
		expect(other.ana.status()).toBe("none");
		expect(other.items.size).toBe(0);
	});

	it("an old answer about the key set does not wipe keys adopted meanwhile", async () => {
		const { ana, slot, s } = await unlocked();
		let answer: () => void = () => undefined;
		s.keys.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				answer = resolve;
			});
			throw refusal(404, "not_found");
		});
		const asking = slot.verify(ANA, s.api);
		await ana.unlock(PASSWORD, s.api);
		answer();
		await asking;
		expect(ana.status()).toBe("ready");
	});
});

describe("no server answer takes a protected account's keys", () => {
	const LOST = [
		["is gone", (s: ReturnType<typeof server>) => (s.at.gone = true)],
		[
			"was made at another time",
			(s: ReturnType<typeof server>) => (s.at.createdAt = MADE_AGAIN),
		],
	] as const;
	const sealed = () => {
		const key = { keyId: new Uint8Array(16), key: new Uint8Array(32).fill(3) };
		return { key, bytes: sealRecord(p, key, CTX, 1, { title: "x" }) };
	};

	/** A protected phone whose server lost the key set. */
	async function lost() {
		const ph = await unlocked();
		ph.says.protection = "protected";
		ph.s.at.gone = true;
		await ph.slot.verify(ANA, ph.s.api);
		return ph;
	}

	it.each(LOST)(
		"a key set that %s keeps them, opens what is here and seals nothing new",
		async (_name, lose) => {
			const { ana, slot, s, says, start } = await unlocked();
			const keys = ana.current();
			const bytes = sealRecord(p, keys?.sealKey() ?? sealed().key, CTX, 1, {
				title: "Coffee",
			});
			says.protection = "protected";
			const tell = jest.fn();
			ana.subscribe(tell);
			lose(s);
			await slot.verify(ANA, s.api);
			expect(ana.status()).toBe("keySetChanged");
			expect(tell).toHaveBeenCalled();
			// Also for whoever asked for the keys before the answer came.
			expect(() => keys?.sealKey()).toThrow("changed");
			// And after a restart, before the server is asked again.
			const again = h.keyHolderFor(ANA, start());
			expect(await again.load()).toBe("keySetChanged");
			const now = again.current();
			expect(() => now?.sealKey()).toThrow("changed");
			expect(
				openRecord(p, now?.findKey ?? (() => undefined), CTX, bytes).record,
			).toEqual({ title: "Coffee" });
		},
	);

	it("an account the phone cannot tell about keeps them too", async () => {
		const { ana, slot, s, says } = await unlocked();
		says.protection = "unknown";
		s.at.gone = true;
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("keySetChanged");
	});

	it("the same key set back on the server makes them usable again", async () => {
		const { ana, slot, s, start } = await lost();
		s.at.gone = false;
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("ready");
		expect(await h.keyHolderFor(ANA, start()).load()).toBe("ready");
	});

	it("a password that opens another key set replaces nothing, also after a restart", async () => {
		const { ana, slot, s, items, start } = await lost();
		const mine = toHex(ana.current()?.accountKey() ?? new Uint8Array());
		s.at.gone = false;
		s.at.body = otherBody;
		s.at.createdAt = MADE_AGAIN;
		await ana.unlock(PASSWORD, s.api);
		expect(ana.status()).toBe("keySetChanged");
		await slot.keepOnly(null);
		const later = start();
		await later.keepOnly(h.idOf(ANA));
		await h.keyHolderFor(ANA, later).unlock(PASSWORD, s.api);
		expect(h.keyHolderFor(ANA, later).status()).toBe("keySetChanged");
		expect(JSON.parse([...items.values()][0] ?? "{}").createdAt).toBe(MADE);
		expect(
			toHex(
				h.keyHolderFor(ANA, later).current()?.accountKey() ?? new Uint8Array(),
			),
		).toBe(mine);
	});

	it("another public key alone is a change that asking for the date does not clear, and the right key does", async () => {
		const { ana, slot, s, says } = await unlocked();
		says.protection = "protected";
		const keys = (publicKey: Uint8Array): AccountKeys => ({
			createdAt: MADE,
			publicKey,
			accountKey: (ana.current()?.accountKey() ?? new Uint8Array(32)).slice(),
			collectionKeys: [sealed().key],
		});
		const foreign = keys(new Uint8Array(32).fill(5));
		await ana.adopt(foreign);
		expect(ana.status()).toBe("keySetChanged");
		expect(zeroed(foreign.accountKey)).toBe(true);
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("keySetChanged");
		await ana.unlock(PASSWORD, s.api);
		expect(ana.status()).toBe("ready");
	});

	it("the same keys under another date are the same set: the mark goes and the date is updated", async () => {
		const { ana, slot, s, items } = await lost();
		expect(ana.status()).toBe("keySetChanged");
		s.at.gone = false;
		s.at.createdAt = MADE_AGAIN;
		await slot.verify(ANA, s.api);
		// The date alone cannot tell; opening the set can.
		expect(ana.status()).toBe("keySetChanged");
		await ana.unlock(PASSWORD, s.api);
		expect(ana.status()).toBe("ready");
		expect(JSON.parse([...items.values()][0] ?? "{}")).toMatchObject({
			change: null,
			createdAt: MADE_AGAIN,
		});
		await slot.verify(ANA, s.api);
		expect(ana.status()).toBe("ready");
	});

	it("the same public key with another account key is not the same set", async () => {
		const { ana, slot, says, items } = await unlocked();
		says.protection = "protected";
		const publicKey = fromBase64Url(
			JSON.parse([...items.values()][0] ?? "{}").publicKey,
		) as Uint8Array;
		await slot.adopt(ANA, {
			createdAt: MADE,
			publicKey,
			accountKey: new Uint8Array(32).fill(4),
			collectionKeys: [sealed().key],
		});
		expect(ana.status()).toBe("keySetChanged");
	});

	it("a stored copy that cannot be read is not written over by a new unlock", async () => {
		const { items, fail, s, start } = await lost();
		const before = [...items.values()][0];
		const slot = start();
		await slot.keepOnly(h.idOf(ANA));
		fail.read = true;
		s.at.gone = false;
		await h.keyHolderFor(ANA, slot).unlock(PASSWORD, s.api);
		expect(h.keyHolderFor(ANA, slot).status()).toBe("ready");
		expect([...items.values()][0]).toBe(before);
	});

	it("P08: a session the server ends after the set went missing leaves the stored copy, now and at the next start", async () => {
		const { ana, slot, items, start } = await lost();
		await slot.keepOnly(null);
		expect(ana.current()).toBeNull();
		expect(items.size).toBe(1);
		await start().keepOnly(null);
		expect(items.size).toBe(1);
		const back = start();
		await back.keepOnly(h.idOf(ANA));
		expect(await h.keyHolderFor(ANA, back).load()).toBe("keySetChanged");
	});

	it("a session that ends while the mark is being written still leaves the marked copy", async () => {
		const { slot, items, s, says, start } = await unlocked();
		says.protection = "protected";
		s.at.gone = true;
		let ended: Promise<void> | undefined;
		slot.subscribe(() => {
			ended ??= slot.keepOnly(null);
		});
		await slot.verify(ANA, s.api);
		await ended;
		await start().keepOnly(null);
		expect(items.size).toBe(1);
	});

	it("a mark that could not be written still keeps the copy when the session ends", async () => {
		const { slot, items, fail, s, says } = await unlocked();
		says.protection = "protected";
		s.at.gone = true;
		fail.write = true;
		await slot.verify(ANA, s.api);
		await slot.keepOnly(null);
		expect(items.size).toBe(1);
	});

	it("a sign-out or a reinstall, and another account, still wipe them", async () => {
		const out = await lost();
		const accountKey = out.ana.current()?.accountKey() as Uint8Array;
		await out.slot.wipe(null);
		expect(zeroed(accountKey)).toBe(true);
		expect(out.items.size).toBe(0);
		const other = await lost();
		await other.slot.keepOnly(h.idOf(BO));
		expect(other.items.size).toBe(0);
	});
});
