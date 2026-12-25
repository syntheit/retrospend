import "../../test/phone";
import type { PasswordUnlock } from "@retrospend/crypto/client";
import { light } from "@retrospend/tokens/theme";
import { asideNote } from "@/data/device-store";
import { engineScope } from "@/data/engine-db/names";
import { create } from "@/data/outboxFixtures";
import { accountScope } from "@/data/scope";
import { StoreNotReady } from "@/data/store";
import { protectionRun } from "@/features/settings/protection/run";
import { protectionState } from "@/protection/state";
import { pushScope } from "@/push/enabled";
import {
	BASE,
	doing,
	files,
	held,
	KEYS_ITEM,
	keyItem,
	launch,
	live,
	ME,
	MINE,
	newPhone,
	OTHER,
	SERVER_ITEM,
	secrets,
	seen,
	server,
	storedKeys,
	TOKEN,
	wait,
	world,
} from "../../test/phone";
import { fileOf, rowsIn, startStore } from "../../test/storeDisk";

const mockCover = jest.fn();
jest.mock("../../modules/app-cover", () => ({
	AppCover: { set: (color: string | null) => mockCover(color) },
}));
beforeEach(() => mockCover.mockReset());

// The cold start: what the session says on each render while the saved
// server and the keystore are read and /me is checked. Sign-in must never be
// shown on the way to Home.

/** A phone with a token, and the profile of `me` from an earlier run. */
async function phoneWith(opts: {
	token: boolean;
	cached: boolean;
	id?: string;
}) {
	await newPhone();
	if (opts.token) secrets().set(TOKEN, "t");
	if (!opts.cached) return;
	const store = startStore(world.phone);
	const meId = opts.id ?? ME.id;
	const scope = pushScope({ baseUrl: BASE, meId });
	await store.setSignedIn({ baseUrl: BASE, meId });
	const { cache } = await store.createAccount(scope);
	await cache.set(
		`cache:${scope}:me`,
		JSON.stringify({
			schema: 1,
			fetchedAt: "2026-10-01T00:00:00.000Z",
			data: { ...ME, id: meId },
		}),
	);
}
async function coldStart(
	opts: { token: boolean; cached: boolean },
	settle?: number,
) {
	await phoneWith(opts);
	await launch(settle);
}

const statuses = () => seen.map((s) => s.status);

describe("the client", () => {
	it("makes its own idempotency keys, since Hermes has no crypto.randomUUID", async () => {
		await coldStart({ token: true, cached: true });
		expect(world.clientOptions?.newIdempotencyKey?.()).toBe("key-1");
	});
});

describe("the account's outbox", () => {
	it("is filed under the scope push uses for the same account", async () => {
		await coldStart({ token: true, cached: true });
		expect(live.local?.outbox.scope).toBe(
			pushScope({ baseUrl: BASE, meId: ME.id }),
		);
	});
});

describe("the server address", () => {
	it("is shared, so the device engine can name its database for this server", async () => {
		await coldStart({ token: true, cached: true });
		expect(live.baseUrl).toBe(BASE);
	});
});

describe("cold start", () => {
	it("opens signed in from the cache with no signed-out render in between", async () => {
		await coldStart({ token: true, cached: true });
		expect(statuses()).not.toContain("signedOut");
		expect(statuses()[0]).toBe("loading");
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", offline: false });
	});

	it("is signed in before /me answers", async () => {
		await phoneWith({ token: true, cached: true });
		world.me = () => new Promise(() => {});
		await launch();
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me: ME });
		expect(statuses()).not.toContain("signedOut");
	});

	it("ends the session when /me says 401 after the optimistic open", async () => {
		let reject: (e: unknown) => void = () => {};
		await phoneWith({ token: true, cached: true });
		world.me = () => new Promise((_, r) => (reject = r));
		await launch();
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me: ME });
		await doing(async () => {
			reject({ status: 401 });
		});
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(secrets().has(TOKEN)).toBe(false);
	});

	it("falls back to offline after the timeout when /me hangs and nothing is cached", async () => {
		await phoneWith({ token: true, cached: false });
		world.me = () => new Promise(() => {});
		await launch(3900);
		expect(new Set(statuses())).toEqual(new Set(["loading"]));
		await wait(4100);
		expect(seen.at(-1)).toMatchObject({
			status: "signedIn",
			me: null,
			offline: true,
		});
		expect(statuses()).not.toContain("signedOut");
	});

	it("goes to sign-in when there is no token", async () => {
		await coldStart({ token: false, cached: false });
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
		expect(statuses()).not.toContain("signedIn");
	});

	it("goes to sign-in when no server is saved", async () => {
		await newPhone();
		secrets().delete("retrospend.serverUrl");
		await launch();
		expect(seen[0]).toEqual({ status: "loading" });
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
	});
});

it("a start with an account and a neighbor reads each keystore item of the store, and the token, once", async () => {
	await phoneWith({ token: true, cached: true });
	await startStore(world.phone).createAccount("https://srv.example|u2");
	const { get } = world.phone.secrets;
	const reads: string[] = [];
	world.phone.secrets.get = async (name) => {
		reads.push(name);
		return get(name);
	};
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	const ofStore = reads.filter((name) => !/protection/.test(name)).sort();
	expect(ofStore).toEqual([...new Set(ofStore)]);
	// The server, the token, the device file, the two accounts and, once the app
	// shows, whether a session that was replaced is left to end.
	expect(ofStore).toHaveLength(6);
});

describe("the account's keys", () => {
	const lostSet = Object.assign(new Error("x"), {
		status: 404,
		code: "not_found",
	});
	/** A start with keys left on the phone. */
	async function start(opts: {
		token: boolean;
		id?: string;
		keysOf?: string;
		change?: string;
	}) {
		await phoneWith({ ...opts, cached: opts.token });
		secrets().set(KEYS_ITEM, storedKeys(opts.keysOf ?? opts.id, opts.change));
		await launch();
	}
	const kept = () => Boolean(secrets().get(KEYS_ITEM));
	/** The answer to GET /me, given later. */
	function later() {
		let reject: (e: unknown) => void = () => {};
		world.me = () => new Promise((_, r) => (reject = r));
		return (error: unknown) => doing(async () => reject(error));
	}

	it("stay on the phone for the signed-in account", async () => {
		await start({ token: true });
		expect(world.keys).toHaveBeenCalledTimes(1);
		expect(kept()).toBe(true);
	});

	it("P08: go on a sign-out", async () => {
		await start({ token: true });
		await doing(async () => live.signOut());
		expect(kept()).toBe(false);
	});

	it("P08: go when the server ended the session", async () => {
		await start({ token: true });
		const answer = later();
		await launch();
		expect(kept()).toBe(true);
		await answer({ status: 401 });
		await wait(0);
		expect(kept()).toBe(false);
	});

	it("P08: go when they are another account's, or an earlier install's with nobody signed in", async () => {
		await start({ token: true, keysOf: "u2" });
		expect(kept()).toBe(false);
		await start({ token: false });
		expect(kept()).toBe(false);
	});

	it("P08: stay when the session ends after the server lost the key set of a protected account", async () => {
		const id = "u19";
		await phoneWith({ token: true, cached: true, id });
		world.me = async () => ({ ...ME, id, protection: "ON" });
		await launch();
		secrets().set(KEYS_ITEM, storedKeys(id));
		world.keys.mockRejectedValue(lostSet);
		const answer = later();
		await launch();
		expect(JSON.parse(secrets().get(KEYS_ITEM) ?? "{}").change).toBe("set");
		await answer({ status: 401 });
		await wait(0);
		expect(live.state).toEqual({ status: "signedOut", expired: true });
		expect(kept()).toBe(true);
		await launch();
		expect(kept()).toBe(true);
	});

	it("go on a sign-out and on a reinstall even when the server lost their key set", async () => {
		const id = "u19";
		await phoneWith({ token: true, cached: true, id });
		secrets().set(KEYS_ITEM, storedKeys(id, "set"));
		world.me = async () => ({ ...ME, id, protection: "ON" });
		world.keys.mockRejectedValue(lostSet);
		await launch();
		expect(kept()).toBe(true);
		await doing(async () => live.signOut());
		expect(kept()).toBe(false);
		// The Keychain outlives an uninstall; the files do not.
		secrets().set(KEYS_ITEM, storedKeys(id, "set"));
		secrets().set(TOKEN, "t");
		for (const file of files()) world.phone.deps.deleteFile(file);
		await launch();
		expect(live.baseUrl).toBeNull();
		await doing(async () => server.connect(BASE));
		await wait(100);
		expect(kept()).toBe(false);
		expect(secrets().get(TOKEN) || null).toBeNull();
	});

	it("go when the server says the key set changed", async () => {
		await phoneWith({ token: true, cached: true });
		secrets().set(KEYS_ITEM, storedKeys());
		world.keys.mockResolvedValue({ createdAt: "2026-12-25T10:00:00.000Z" });
		await launch();
		expect(kept()).toBe(false);
	});

	const signIn = () => live.signIn("ana@example.com", "typed");

	it("a sign-in opens them with its own derivation before the app shows, and a failure there does not stop it", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		world.unlock = {
			secret: "SECRET",
			wrapKey: new Uint8Array(32),
			kdf: { salt: "", memoryKiB: 1, passes: 1 },
			wipe,
		} as PasswordUnlock;
		const statusAtOpen: string[] = [];
		world.openKeys.mockImplementation(async () => {
			statusAtOpen.push(live.state.status);
			throw new Error("Network request failed");
		});
		await doing(signIn);
		expect(world.openKeys.mock.calls[0]?.[0]).toEqual({ authKey: "SECRET" });
		expect(statusAtOpen).toEqual(["signedOut"]);
		expect(live.state.status).toBe("signedIn");
		expect(wipe).toHaveBeenCalled();
	});

	it("wipes the derivation of a sign-in that could not read the profile", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		world.unlock = { wipe };
		world.me = async () => {
			throw new Error("Network request failed");
		};
		await doing(signIn);
		expect(wipe).toHaveBeenCalledTimes(1);
		expect(world.openKeys).not.toHaveBeenCalled();
	});

	it("wipes the derivation when the account cannot be stored", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		world.unlock = { wipe };
		world.refuse.full = true;
		let step: unknown;
		await doing(async () => {
			step = await signIn();
		});
		expect(step).toEqual({ status: "error", reason: "unknown" });
		expect(live.state.status).toBe("signedOut");
		expect(wipe).toHaveBeenCalledTimes(1);
	});

	it("wipes the derivation when the server is changed on the two-factor step", async () => {
		await start({ token: false });
		const wipe = jest.fn();
		world.unlock = { wipe };
		await doing(async () => server.disconnect());
		expect(wipe).toHaveBeenCalledTimes(1);
	});
});

// The device engine keeps files on the phone for the account it runs for; the
// sweep leaves only the signed-in account's (data/engine-db/sweep.ts).
describe("the device engine's files", () => {
	const mine = engineScope(BASE, "u1");

	it("keeps the signed-in account's at the app start", async () => {
		await phoneWith({ token: true, cached: true });
		world.me = () => new Promise(() => {});
		await launch();
		expect(world.sweep.mock.calls).toEqual([[mine]]);
	});

	it("keeps none once the session ended on the server, which skips sign-out", async () => {
		await phoneWith({ token: true, cached: true });
		let reject: (e: unknown) => void = () => {};
		world.me = () => new Promise((_, r) => (reject = r));
		await launch();
		await doing(async () => reject({ status: 401 }));
		expect(world.sweep.mock.calls).toEqual([[mine], [null]]);
	});

	it("keeps none when nobody is signed in at the app start", async () => {
		await coldStart({ token: false, cached: false });
		expect(world.sweep.mock.calls).toEqual([[null]]);
	});

	it("waits while an account is signed in but its profile is not loaded", async () => {
		await phoneWith({ token: true, cached: false });
		world.me = () => new Promise(() => {});
		await launch(8000);
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me: null });
		expect(world.sweep).not.toHaveBeenCalled();
	});
});

describe("what screens remember for the person (searches, settle method, People tab)", () => {
	const choices = () => held(MINE, "cache").filter((k) => k.startsWith("ui."));

	it("goes at sign-out, not before", async () => {
		await coldStart({ token: true, cached: true });
		world.choices.set("search.recent", "rent");
		await launch();
		expect(world.choices.get("search.recent")).toBe("rent");
		await doing(async () => live.signOut());
		expect(() => world.choices.get("search.recent")).toThrow(StoreNotReady);
		expect(choices()).toEqual([]);
	});

	it("goes when the session ended on the server", async () => {
		await coldStart({ token: true, cached: true });
		world.choices.set("search.recent", "rent");
		await wait(0);
		expect(choices()).toEqual(["ui.search.recent"]);
		world.me = async () => Promise.reject({ status: 401 });
		await launch();
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(choices()).toEqual([]);
	});
});

describe("a store that cannot be opened yet", () => {
	it("is not a sign-out: it is tried again, and nothing is swept or cleared meanwhile", async () => {
		await phoneWith({ token: true, cached: true });
		world.phone.secrets.failing.get = true;
		// The saved server is read before the store: that one read passes.
		const { get } = world.phone.secrets;
		world.phone.secrets.get = async (name) =>
			name === SERVER_ITEM || name === TOKEN
				? (secrets().get(name) ?? null)
				: get(name);
		await launch(2500);
		expect(seen.at(-1)).toEqual({ status: "notReady" });
		// Not "nothing waits": nobody can say, so a sign-out asks first.
		await expect(live.unsyncedCount()).rejects.toThrow(StoreNotReady);
		expect(statuses()).not.toContain("signedOut");
		expect(world.sweep).not.toHaveBeenCalled();
		expect(secrets().has(TOKEN)).toBe(true);
		// Nor does a sign-out that nobody agreed to begin.
		let out: string | undefined;
		await doing(async () => {
			out = await live.signOut();
		});
		expect([out, secrets().has(TOKEN)]).toEqual(["unsent", true]);
		// Try again asks at once, without waiting for the next try.
		world.phone.secrets.failing.get = false;
		await doing(async () => live.retryStore());
		await wait(0);
		expect(seen.at(-1)).toMatchObject({ status: "signedIn", me: ME });
		expect(statuses()).not.toContain("signedOut");
	});
});

describe("an iPhone restored from a backup: every file, no keystore item", () => {
	/** The account's files as the old phone left them, with an unsent change, and nobody of this run knowing it. */
	async function restored(id: string) {
		await phoneWith({ token: true, cached: true, id });
		const scope = accountScope(BASE, id);
		const { durable } = await startStore(world.phone).createAccount(scope);
		await durable.set(`outbox:${scope}:0000000001:a`, "unsent");
		const old = fileOf(world.phone, scope);
		secrets().clear();
		return { scope, aside: `aside-${old}` };
	}
	/** The person finds the server again and signs in. */
	async function signIn() {
		await launch();
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		await doing(async () => server.connect(BASE));
		await wait(100);
		let step: unknown;
		await doing(async () => {
			step = await live.signIn("ana@example.com", "typed");
		});
		await wait(0);
		return step;
	}
	const TOLD =
		"Unsent changes from your old phone, if there were any, couldn't be opened";

	it("the person signs in, is told once, and the old changes are kept aside", async () => {
		const { scope, aside } = await restored("u31");
		world.me = async () => ({ ...ME, id: "u31" });
		expect(await signIn()).toEqual({ status: "signedIn" });
		expect(live.state).toMatchObject({ status: "signedIn", offline: false });
		// Nobody can count what was set aside, so a sign-out asks.
		expect(await live.unsyncedCount()).toBeNull();
		expect(rowsIn(world.dir, aside)).toEqual([`outbox:${scope}:0000000001:a`]);
		// Until the person has closed it, it is said again.
		await launch();
		expect(world.alert.mock.calls.map(([title]) => title)).toEqual([
			TOLD,
			TOLD,
		]);
		await doing(async () => world.alert.mock.calls[1]?.[2]?.[0]?.onPress?.());
		world.alert.mockClear();
		await launch();
		expect(live.state.status).toBe("signedIn");
		expect(world.alert).not.toHaveBeenCalled();
	});

	it("the sign-in is settled once the account is on the phone", async () => {
		await restored("u36");
		world.me = async () => ({ ...ME, id: "u36" });
		await signIn();
		expect(secrets().has(TOKEN)).toBe(true);
		expect([...secrets().keys()].filter((k) => /signedin/.test(k))).toEqual([]);
	});

	it("a sign-out after that deletes what was set aside, and says nothing more of it", async () => {
		const { scope, aside } = await restored("u35");
		world.me = async () => ({ ...ME, id: "u35" });
		await signIn();
		await doing(async () =>
			live.signOut({ discardUnsynced: Number.POSITIVE_INFINITY }),
		);
		expect(files().filter((name) => name.startsWith("aside-"))).toEqual([]);
		expect(files()).not.toContain(aside);
		expect(await world.store.device.get(asideNote(scope))).toBeNull();
	});

	it("whichever step of a sign-in the app dies at, a plain start still opens the account", async () => {
		let kills = 0;
		for (let at = 1; ; at++) {
			const id = `k${at}`;
			await restored(id);
			world.me = async () => ({ ...ME, id });
			await launch();
			await doing(async () => server.connect(BASE));
			await wait(100);
			world.death = { at: world.death.steps + at, steps: world.death.steps };
			await doing(async () => {
				await live.signIn("ana@example.com", "typed").catch(() => undefined);
			});
			await wait(100);
			const died = world.death.steps >= world.death.at;
			await launch();
			await wait(100);
			// Before the token was saved nobody signed in, and nothing was touched.
			if (secrets().has(TOKEN)) {
				expect([at, live.state.status]).toEqual([at, "signedIn"]);
				if (died) kills += 1;
			}
			if (!died) break;
		}
		expect(kills).toBeGreaterThan(10);
	});

	it("a protected account is known as protected again before its files are made", async () => {
		const { scope } = await restored("u32");
		world.me = async () => ({ ...ME, id: "u32", protection: "ON" });
		const known: unknown[] = [];
		const { createAccount } = await launch().then(() => world.store);
		expect(protectionState.peek(scope)).toBeNull();
		world.store.createAccount = async (...args) => {
			known.push(protectionState.peek(scope));
			return createAccount(...args);
		};
		await doing(async () => server.connect(BASE));
		await wait(100);
		await doing(async () => live.signIn("ana@example.com", "typed"));
		await wait(0);
		expect(live.state.status).toBe("signedIn");
		expect(known[0]).toBe("protected");
		expect([...secrets().values()]).toContain("ON");
		expect(world.alert.mock.calls.map(([title]) => title)).toEqual([TOLD]);
	});

	it("without the profile nothing is made, set aside or said", async () => {
		await restored("u33");
		const before = files().filter((name) => /-(queue|cache)\.db$/.test(name));
		world.me = async () => {
			throw new Error("Network request failed");
		};
		expect(await signIn()).toEqual({ status: "error", reason: "network" });
		expect(files()).toEqual(expect.arrayContaining(before));
		expect(files().filter((name) => name.startsWith("aside-"))).toEqual([]);
		expect(world.alert).not.toHaveBeenCalled();
	});

	it("a start with a session but no key changes nothing, even once the server answers", async () => {
		const { scope, aside } = await restored("u34");
		secrets().set(SERVER_ITEM, BASE).set(TOKEN, "t");
		world.me = async () => ({ ...ME, id: "u34" });
		await launch();
		expect(live.state).toEqual({ status: "notReady" });
		expect(files()).toContain(aside.replace("aside-", ""));
		expect(keyItem(scope)).toBeUndefined();
	});
});

describe("a session's end in which something cannot be cleared", () => {
	it("a sign-out finishes, does the rest and reports what failed", async () => {
		await coldStart({ token: true, cached: true });
		const failure = new Error("engine");
		world.wipeEngine.mockRejectedValueOnce(failure);
		await doing(async () => live.signOut({ discardUnsynced: 1 }));
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: false });
		expect(secrets().has(TOKEN)).toBe(false);
		expect(world.record.mock.calls).toEqual([["crash", failure]]);
	});

	it("a session the server ended still loses its token, and the failure is reported", async () => {
		await coldStart({ token: true, cached: true });
		world.refuse.full = true;
		world.me = async () => Promise.reject({ status: 401 });
		await launch();
		expect(seen.at(-1)).toEqual({ status: "signedOut", expired: true });
		expect(secrets().has(TOKEN)).toBe(false);
		expect(world.record.mock.calls.length).toBeGreaterThan(0);
	});
});

describe("a turn-on or turn-off under way", () => {
	/** Turning on for the signed-in account; it ends only when it is aborted. */
	async function running(): Promise<AbortSignal> {
		let signal: AbortSignal | undefined;
		const turnOn = (_: unknown, s: AbortSignal) => {
			signal = s;
			return new Promise(() => undefined);
		};
		await doing(async () => {
			expect(protectionRun.show(MINE, "on")).toBe(true);
			void protectionRun.confirm(
				protectionRun.get(MINE) as never,
				{ lifecycle: { turnOn } as never, readBack: async () => "unknown" },
				async () => true,
			);
		});
		expect(protectionRun.get(MINE)?.phase).toBe("running");
		return signal as AbortSignal;
	}

	it("is aborted and forgotten on a sign-out, before anything is waited for", async () => {
		await coldStart({ token: true, cached: true });
		const signal = await running();
		await doing(async () => {
			const out = live.signOut();
			expect(signal.aborted).toBe(true);
			await out;
		});
		expect(protectionRun.get(MINE)).toBeNull();
		expect(protectionRun.show(MINE, "off")).toBe(false);
	});

	it("is aborted and forgotten when the server ends the session", async () => {
		let reject: (e: unknown) => void = () => {};
		await phoneWith({ token: true, cached: true });
		world.me = () => new Promise((_, r) => (reject = r));
		await launch();
		const signal = await running();
		await doing(async () => reject({ status: 401 }));
		await wait(10);
		expect(signal.aborted).toBe(true);
		expect(protectionRun.get(MINE)).toBeNull();
	});

	it("is not the next account's", async () => {
		await coldStart({ token: true, cached: true });
		await running();
		await doing(async () => live.signOut());
		world.me = async () => ({ ...ME, id: "u2" });
		await doing(async () => {
			await live.signIn("b@example.test", "pw");
		});
		expect(live.state).toMatchObject({ status: "signedIn", me: { id: "u2" } });
		expect(protectionRun.get(OTHER)).toBeNull();
		expect(protectionRun.get(MINE)).toBeNull();
		expect(protectionRun.show(OTHER, "on")).toBe(true);
	});

	it("is stopped by a sign-out that then finds unsent changes, and can be started again", async () => {
		await coldStart({ token: true, cached: true });
		const signal = await running();
		await live.local?.outbox.enqueue(create("e1"));
		let answer: string | undefined;
		await doing(async () => {
			answer = await live.signOut();
		});
		expect(answer).toBe("unsent");
		expect(signal.aborted).toBe(true);
		expect(live.state.status).toBe("signedIn");
		expect(protectionRun.show(MINE, "on")).toBe(true);
	});
});

describe("the app switcher's picture", () => {
	/** A signed-in phone; what it was told of the picture so far, latest last. */
	async function phoneOf(id: string, protection: "ON" | "OFF") {
		await phoneWith({ token: true, cached: true, id });
		world.me = async () => ({ ...ME, id, protection });
		await launch();
		expect(live.state.status).toBe("signedIn");
		return mockCover.mock.calls.map(([color]) => color);
	}

	it("shows nothing of a protected account, until protection ends here", async () => {
		expect(await phoneOf("u51", "ON")).toEqual([light.color.bg]);
		await doing(() => protectionState.turnedOff(accountScope(BASE, "u51")));
		expect(mockCover.mock.calls.at(-1)).toEqual([null]);
	});

	it("is the ordinary one again after a sign-out", async () => {
		expect(await phoneOf("u52", "ON")).toEqual([light.color.bg]);
		await doing(async () => live.signOut());
		expect(mockCover.mock.calls.at(-1)).toEqual([null]);
	});

	it("is never touched for an account without protection", async () => {
		expect(await phoneOf("u53", "OFF")).toEqual([]);
		await doing(async () => live.signOut());
		expect(mockCover).not.toHaveBeenCalled();
	});
});
