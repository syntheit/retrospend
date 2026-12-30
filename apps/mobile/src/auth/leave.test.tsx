import "../../test/phone";
import { LEFT } from "@/data/device-store";
import { bookedRow, booking, create } from "@/data/outboxFixtures";
import type { KeyValueStore } from "@/data/store";
import { protectionState } from "@/protection/state";
import * as control from "@/push/control";
import { createEnabledStore } from "@/push/enabled";
import {
	agree,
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
	press,
	secrets,
	server,
	storedKeys,
	TOKEN,
	wait,
	world,
} from "../../test/phone";
import { fileOf, seedPlain, startStore } from "../../test/storeDisk";
import type { SignedOut } from "./leave";
import * as tokenStore from "./token-store";

const mockEmpty = jest.fn(async () => {});
jest.mock("../../modules/app-cover/urlCache", () => ({
	UrlCache: { empty: () => mockEmpty() },
}));

const { tokenTag } = tokenStore;

// Every way an account leaves the phone, over the real session, store and disk:
// a sign-out, a confirmed discard and an account the server deleted destroy its
// key, whatever state the store, the disk or the keystore are in and whichever
// step the app dies at. A session the server ends destroys nothing. Another
// account on the phone is never touched.

const UNSENT = `outbox:${MINE}:0000000001:mine`;
const THEIRS = [
	`acked:${OTHER}:0000000002:sent`,
	`outbox:${OTHER}:0000000001:theirs`,
];
const files4 = () => files().filter((f) => /-(queue|cache)\.db$/.test(f));

/** An account in use, with an unsent change, reads, keys and a token; another one left unsent changes here. */
async function signedIn() {
	await newPhone();
	const theirs = await startStore(world.phone).createAccount(OTHER);
	for (const key of THEIRS) await theirs.durable.set(key, "{}");
	secrets().set(TOKEN, "t");
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	await live.local?.outbox.enqueue(create("mine"));
	await live.local?.outbox.enqueue(
		create("sent", booking("sent", null, bookedRow("sent"))),
	);
	await live.local?.outbox.markSent("sent", { version: "v" });
	await live.local?.cache.write("home", 1, { spent: 1 });
	// What other parts of the app keep, whatever they call it.
	await live.local?.store.durable.set(
		`protected:${MINE}:action:1`,
		JSON.stringify({ n: 1, gone: 1 }),
	);
	await live.local?.store.cache.set(`protectedRows:${MINE}:record:1`, "{}");
	secrets().set(KEYS_ITEM, storedKeys());
	expect(held(MINE)).toContain(UNSENT);
	return keyItem(MINE) ?? "";
}

/** The other account's rows, and its own key, as they were. */
function theirsStand() {
	expect(held(OTHER)).toEqual(THEIRS);
	expect(keyItem(OTHER)).toMatch(/^[0-9a-f]{64}$/);
}

/** The key is nowhere, nothing of the account can be read, and a sign-in works at once, with nothing of before. */
async function gone(key: string) {
	await wait(6000);
	expect([...secrets().values()]).not.toContain(key);
	expect(secrets().get(TOKEN) || null).toBeNull();
	expect(secrets().get(KEYS_ITEM) || null).toBeNull();
	theirsStand();
	await doing(async () => {
		await live.signIn("ana@example.com", "typed");
	});
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect(await live.local?.outbox.all()).toEqual([]);
	expect(held(MINE)).toEqual([]);
	expect(held(MINE, "cache")).toEqual([`cache:${MINE}:me`]);
	await live.local?.outbox.enqueue(create("new"));
	// What the next start still finds to do is not about this.
	await launch();
	expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	expect((await live.local?.outbox.all())?.map((e) => e.clientId)).toEqual([
		"new",
	]);
	expect(files4()).toHaveLength(4);
	theirsStand();
}

const signOut = async (agreed?: boolean | number) => {
	const discardUnsynced =
		agreed === true ? Number.POSITIVE_INFINITY : Number(agreed ?? 0);
	let out: SignedOut | undefined;
	await doing(async () => {
		out = await live.signOut({ discardUnsynced });
	});
	return out;
};
const unauthorized = async () => Promise.reject({ status: 401 });

describe("a sign-out", () => {
	it("destroys the key, the files, the token and the protection keys, and nothing of another account", async () => {
		const key = await signedIn();
		expect(await signOut(true)).toBe("done");
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		expect(keyItem(MINE)).toBe(LEFT);
		expect(files4()).toHaveLength(2);
		// It is no reinstall: the server is still the saved one.
		expect(live.baseUrl).toBe(BASE);
		await gone(key);
	});

	it("does nothing while unsent changes were not agreed to, also ones that came after the count", async () => {
		const key = await signedIn();
		expect(await live.unsyncedCount()).toBe(1);
		expect(await signOut()).toBe("unsent");
		expect(live.state.status).toBe("signedIn");
		expect(keyItem(MINE)).toBe(key);
		await live.local?.outbox.discard("mine");
		expect(await signOut()).toBe("done");
	});

	it("counts a protected account's own changes and what a restore set aside, and asks about them", async () => {
		const key = await signedIn();
		await live.local?.outbox.discard("mine");
		expect(await live.unsyncedCount()).toBe(0);
		const durable = live.local?.store.durable;
		await durable?.set(
			`protected:${MINE}:action:2`,
			JSON.stringify({ n: 2, action: { key: "k" } }),
		);
		await durable?.set(`protected:${MINE}:aside:a1`, JSON.stringify({}));
		expect(await live.unsyncedCount()).toBe(2);
		expect(await signOut()).toBe("unsent");
		expect(await signOut(1)).toBe("unsent");
		expect(live.state.status).toBe("signedIn");
		expect(keyItem(MINE)).toBe(key);
		expect(await signOut(2)).toBe("done");
	});

	it("asks about a change there was nothing to send of, as the only copy of it goes", async () => {
		await signedIn();
		await live.local?.outbox.discard("mine");
		// By rows of a vault that nothing proved. Nothing runs it again while the phone
		// is offline, nor once protection ended elsewhere.
		await live.local?.store.durable.set(
			`protected:${MINE}:action:2`,
			JSON.stringify({ n: 2, action: { key: "k" }, isIdle: true }),
		);
		expect(await live.unsyncedCount()).toBe(1);
		expect(await signOut()).toBe("unsent");
		expect(live.state.status).toBe("signedIn");
		expect(await signOut(1)).toBe("done");
	});

	it("destroys the key in the step that counts last: with a server that never answers, no save that was taken is lost", async () => {
		await signedIn();
		await live.local?.outbox.discard("mine");
		world.serverSignOut.mockImplementation(() => new Promise(() => {}));
		const { createPushControl } = control;
		const push = jest
			.spyOn(control, "createPushControl")
			.mockImplementation((args) => ({
				...createPushControl(args),
				disable: () => new Promise(() => {}),
			}));
		const { local } = live;
		await doing(async () => void live.signOut());
		await wait(100);
		// Where the screen still shows the account, a save is a save.
		const saved = await local?.outbox.enqueue(create("typed-late")).then(
			() => true,
			() => false,
		);
		await wait(8000);
		push.mockRestore();
		expect(live.state.status).toBe("signedOut");
		expect([saved, keyItem(MINE)]).toEqual([false, LEFT]);
	});

	it("a change saved in the very moment of the sign-out is counted, and asked about", async () => {
		const key = await signedIn();
		await live.local?.outbox.discard("mine");
		let out: SignedOut | undefined;
		await doing(async () => {
			const saved = live.local?.outbox.enqueue(create("typed-late"));
			out = await live.signOut();
			await saved;
		});
		expect(out).toBe("unsent");
		expect(live.state.status).toBe("signedIn");
		expect(keyItem(MINE)).toBe(key);
		expect(held(MINE).some((k) => k.endsWith(":typed-late"))).toBe(true);
	});

	it("asks again when more is unsent than the person agreed to lose", async () => {
		const key = await signedIn();
		await live.local?.outbox.enqueue(create("later"));
		expect(await signOut(1)).toBe("unsent");
		expect(keyItem(MINE)).toBe(key);
		expect(await signOut(2)).toBe("done");
	});

	it("shows that it is under way until the account is gone", async () => {
		await signedIn();
		expect(live.signingOut).toBe(false);
		let seenBusy = false;
		const { destroyAccount } = world.store;
		world.store.destroyAccount = async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 100));
			return destroyAccount(...args);
		};
		await doing(async () => void live.signOut({ discardUnsynced: 1 }));
		seenBusy = live.signingOut;
		await wait(6000);
		expect([seenBusy, live.signingOut]).toEqual([true, false]);
		expect(live.state.status).toBe("signedOut");
	});

	it("Try again while it is under way opens nothing again", async () => {
		const key = await signedIn();
		world.refuse.open = fileOf(world.phone, MINE);
		await launch();
		world.serverSignOut.mockImplementation(() => new Promise(() => {}));
		await doing(
			async () =>
				void live.signOut({ discardUnsynced: Number.POSITIVE_INFINITY }),
		);
		world.refuse = {};
		await doing(async () => live.retryStore());
		await wait(6000);
		expect(live.state.status).toBe("signedOut");
		await gone(key);
	});

	it("has the server hear of it while the token is there, and does not wait for it for long", async () => {
		const key = await signedIn();
		let token: string | undefined;
		world.serverSignOut.mockImplementation(async () => {
			token = secrets().get(TOKEN);
			return new Promise(() => {});
		});
		await doing(async () => void live.signOut({ discardUnsynced: 1 }));
		expect(token).toBe("t");
		expect(live.state.status).toBe("signedOut");
		await gone(key);
	});

	it("empties what the phone kept once more after the server answered", async () => {
		await signedIn();
		const order: string[] = [];
		mockEmpty.mockImplementation(async () => void order.push("empty"));
		world.serverSignOut.mockImplementation(async () => {
			order.push("sign-out");
			return undefined;
		});
		expect(await signOut(true)).toBe("done");
		expect(order.slice(order.indexOf("sign-out"))).toContain("empty");
	});

	it("drops the sign-in cookie, also when the server never hears of it", async () => {
		await signedIn();
		world.serverSignOut.mockRejectedValue(new Error("offline"));
		expect(await signOut(true)).toBe("done");
		expect(world.clearLocal).toHaveBeenCalled();
	});

	it("so does a session that the server ended", async () => {
		await signedIn();
		await doing(async () => live.endSession());
		expect(live.state.status).toBe("signedOut");
		expect(world.clearLocal).toHaveBeenCalled();
	});

	it("deletes the files the app exported, also one that is in use", async () => {
		await signedIn();
		expect(world.sweepExports).not.toHaveBeenCalledWith({ evenInUse: true });
		await signOut(true);
		expect(world.sweepExports).toHaveBeenCalledWith({ evenInUse: true });
	});

	it("stops this phone's pushes with the system, also when the server never hears of it", async () => {
		const key = await signedIn();
		world.serverSignOut.mockRejectedValue(new Error("offline"));
		expect(await signOut(true)).toBe("done");
		expect(world.unregister).toHaveBeenCalledTimes(1);
		await gone(key);
	});

	it.each([
		["never answers", () => new Promise<undefined>(() => {})],
		["fails", async () => Promise.reject(new Error("no entitlement"))],
	])(
		"a system that %s to that holds nothing up and is no part of the answer",
		async (_what, answer) => {
			const key = await signedIn();
			world.unregister.mockImplementation(answer);
			expect(await signOut(true)).toBe("done");
			await gone(key);
		},
	);

	it("pushes stay on when only another account's leaving is finished", async () => {
		await signedIn();
		await world.store.noteLeft(OTHER);
		await launch();
		expect(live.state.status).toBe("signedIn");
		expect(keyItem(OTHER)).toBe(LEFT);
		expect(world.unregister).not.toHaveBeenCalled();
	});

	it("ends what a sign-in would have waited for: its last steps do not take the new token", async () => {
		await signedIn();
		let heard = () => {};
		world.serverSignOut.mockImplementation(
			() => new Promise((resolve) => (heard = () => resolve(undefined))),
		);
		await doing(async () => {
			void live.signOut({ discardUnsynced: 1 });
		});
		await doing(async () => {
			void live.signIn("ana@example.com", "typed");
		});
		await doing(async () => heard());
		await wait(100);
		expect(secrets().get(TOKEN)).toBe("t2");
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	});

	it("a write under way, and a profile that arrives after it, bring nothing back", async () => {
		const key = await signedIn();
		let answer: (me: unknown) => void = () => {};
		world.me = () => new Promise((resolve) => (answer = resolve));
		await launch();
		const { local } = live;
		await doing(async () => {
			void local?.outbox.markFailed("mine", "offline").catch(() => undefined);
			await live.signOut({ discardUnsynced: 1 });
		});
		await doing(async () => answer(ME));
		await expect(local?.outbox.enqueue(create("late"))).rejects.toThrow(
			"no longer on this phone",
		);
		expect(keyItem(MINE)).toBe(LEFT);
		world.me = async () => ME;
		await gone(key);
	});

	it("tells only this account's changes in the question", async () => {
		await signedIn();
		expect(await live.unsyncedCount()).toBe(1);
	});
});

describe("what the system keeps outside the app", () => {
	/** Ana's reminder will fire, and something she shared was not opened. */
	const kept = () => {
		world.outside.reminders = ["recurring:rent:2026-12-26"];
		world.outside.share = '{"kind":"share","text":"Ana"}';
		world.outside.shown = ["$1,200.00 is due"];
	};
	const nothing = { reminders: [], share: null, shown: [] };

	it.each([
		["a sign-out", () => signOut(true)],
		[
			"a deleted account",
			() => doing(async () => void (await live.deleteAccount(async () => {}))),
		],
	])("%s takes the reminders and the share away at once", async (_way, go) => {
		for (const ios of [true, false]) {
			await signedIn();
			world.outside.ios = ios;
			kept();
			await go();
			expect(world.outside).toMatchObject(nothing);
		}
	});

	it("before the server is heard, and not for a sign-out that did not happen", async () => {
		await signedIn();
		kept();
		expect(await signOut()).toBe("unsent");
		expect(world.outside.reminders).toHaveLength(1);
		expect(world.outside.share).not.toBeNull();
		world.serverSignOut.mockImplementation(() => new Promise(() => {}));
		await doing(async () => void live.signOut({ discardUnsynced: 1 }));
		expect(world.outside).toMatchObject(nothing);
	});

	it("a leaving that is finished at the next start does it too, also beside somebody who is signed in", async () => {
		await signedIn();
		world.outside.schedule.mockRejectedValueOnce(new Error("system"));
		kept();
		expect(await signOut(true)).toBe("left");
		expect(world.outside.reminders).toHaveLength(1);
		await launch();
		expect(world.outside.reminders).toEqual([]);

		await signedIn();
		await world.store.noteLeft(OTHER);
		kept();
		await launch();
		expect(live.state.status).toBe("signedIn");
		expect(world.outside.reminders).toEqual([]);
	});

	it("nobody else takes their place while they are signed in, and they keep both", async () => {
		await signedIn();
		kept();
		world.me = async () => ({ id: "u3", name: "Bo" });
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		expect(live.state).toMatchObject({ me: { id: ME.id } });
		expect(world.outside.reminders).toHaveLength(1);
		expect(world.outside.share).not.toBeNull();
	});

	it("somebody else who signs in after the server ended that session finds no share, the same person does", async () => {
		await signedIn();
		await doing(async () => live.endSession());
		expect(live.state.status).toBe("signedOut");
		// Ana's, not opened, and nobody can say so any more.
		kept();
		await launch();
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(world.outside.share).toContain("Ana");

		await doing(async () => live.endSession());
		await launch();
		world.me = async () => ({ id: "u3", name: "Bo" });
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		expect(live.state).toMatchObject({ me: { id: "u3" } });
		expect(world.outside).toMatchObject(nothing);
	});

	it("somebody else who signs in after the server ended that session finds none of what the app recorded, the same person does", async () => {
		await signedIn();
		world.log = ["Ana's"];
		await doing(async () => live.endSession());
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(live.state).toMatchObject({ me: ME });
		expect(world.log).toEqual(["Ana's"]);
		await doing(async () => live.endSession());
		world.me = async () => ({ id: "u3", name: "Bo" });
		world.newToken = "bos-token";
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		expect(live.state).toMatchObject({ me: { id: "u3" } });
		expect(world.log).toEqual([]);
	});

	it("what the app recorded goes with a sign-out, also one the app died in", async () => {
		await signedIn();
		world.log = ["Ana's"];
		expect(await signOut(true)).toBe("done");
		expect(world.log).toEqual([]);

		await signedIn();
		await world.store.noteLeft(MINE);
		world.log = ["Ana's"];
		await launch();
		expect(live.state.status).toBe("signedOut");
		expect(world.log).toEqual([]);
	});

	it("the same person who signs in again keeps both", async () => {
		await signedIn();
		kept();
		const again = () =>
			doing(async () => {
				await live.signIn("ana@example.com", "typed");
			});
		await again();
		// Also on a phone that did not write down yet whose they are.
		await world.store.device.delete("outside.owner");
		await again();
		expect(world.outside.reminders).toHaveLength(1);
		expect(world.outside.share).not.toBeNull();
	});

	it("a session the server ended stops the reminders, and takes what is shown away", async () => {
		await signedIn();
		kept();
		await doing(async () => live.endSession());
		expect(live.state.status).toBe("signedOut");
		expect(world.outside.reminders).toEqual([]);
		expect(world.outside.shown).toEqual([]);
	});

	it("what is shared while nobody is signed in is there after signing in", async () => {
		await signedIn();
		expect(await signOut(true)).toBe("done");
		world.outside.share = '{"kind":"share","text":"Kiosk"}';
		await launch();
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(world.outside.share).toContain("Kiosk");
	});
});

describe("whatever is damaged, full or refusing", () => {
	it.each<[string, () => void]>([
		[
			"a row that can be read and not changed",
			() => world.phone.damage(fileOf(world.phone, MINE), UNSENT, "stuck"),
		],
		[
			"a page that cannot be read",
			() => world.phone.damage(fileOf(world.phone, MINE), UNSENT),
		],
		[
			"a queue file that is no database under its key",
			() =>
				world.phone.files.set(fileOf(world.phone, MINE), "someone else's key"),
		],
		[
			"a cache file that is none",
			() =>
				world.phone.files.set(
					fileOf(world.phone, MINE, "cache"),
					"someone else's key",
				),
		],
	])("%s stops nothing", async (_what, spoil) => {
		const key = await signedIn();
		spoil();
		await launch();
		expect(await signOut(true)).toBe("done");
		await gone(key);
	});

	it("a full disk: the account is out of reach at once, and the other one is as it was", async () => {
		const key = await signedIn();
		world.refuse.full = true;
		expect(await signOut(true)).toBe("done");
		expect(keyItem(MINE)).toBe(LEFT);
		world.refuse = {};
		await launch();
		expect(live.state.status).toBe("signedOut");
		await gone(key);
	});

	it("files that cannot be deleted: done all the same, and gone at the next start", async () => {
		const key = await signedIn();
		world.refuse.remove = true;
		expect(await signOut(true)).toBe("done");
		expect(files4()).toHaveLength(4);
		world.refuse = {};
		await launch();
		expect(files4()).toHaveLength(2);
		await gone(key);
	});

	it("a keystore that deletes nothing: everything is written over instead", async () => {
		const key = await signedIn();
		world.phone.secrets.failing.delete = true;
		expect(await signOut(true)).toBe("done");
		await launch();
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		await gone(key);
	});

	it("a keystore that refuses everything for a while: it says so, nobody is signed in, and the next start ends it", async () => {
		const key = await signedIn();
		world.refuse.remove = true;
		Object.assign(world.phone.secrets.failing, { set: true, delete: true });
		expect(await signOut(true)).toBe("left");
		expect(live.state.status).toBe("signedOut");
		// Still refusing: the token is there, and opens nothing.
		await launch();
		expect(secrets().get(TOKEN)).toBe("t");
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		theirsStand();
		Object.assign(world.phone.secrets.failing, { set: false, delete: false });
		world.refuse = {};
		await launch();
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		expect(keyItem(MINE)).toBe(LEFT);
		await gone(key);
	});

	it("the same, and the person signs in before the next start: the old changes do not come back, the new ones stay", async () => {
		await signedIn();
		const { failing } = world.phone.secrets;
		world.refuse.remove = true;
		Object.assign(failing, { set: true, delete: true });
		expect(await signOut(true)).toBe("left");
		Object.assign(failing, { set: false, delete: false });
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(await live.local?.outbox.all()).toEqual([]);
		await live.local?.outbox.enqueue(create("new"));
		world.refuse = {};
		await launch();
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(held(MINE)).toContain(`outbox:${MINE}:0000000001:new`);
		expect(held(MINE)).not.toContain(UNSENT);
		expect(files4()).toHaveLength(4);
		theirsStand();
	});

	/** The keystore neither deletes nor writes over this one item, until the answer is called. */
	function refusing(item: string): () => void {
		const fake = world.phone.secrets;
		const { set, delete: remove } = fake;
		const but =
			<A extends unknown[]>(
				call: (name: string, ...rest: A) => Promise<void>,
			) =>
			async (name: string, ...rest: A) => {
				if (name === item) throw new Error("keystore");
				await call(name, ...rest);
			};
		Object.assign(fake, { set: but(set), delete: but(remove) });
		return () => {
			Object.assign(fake, { set, delete: remove });
		};
	}

	it.each([
		["token", TOKEN],
		["protection keys", KEYS_ITEM],
	])(
		"only the %s cannot be destroyed: it says so, and the next start does it",
		async (_what, item) => {
			const key = await signedIn();
			const mend = refusing(item);
			expect(await signOut(true)).toBe("left");
			expect(secrets().get(item)).toBeTruthy();
			mend();
			await launch();
			expect(live.state.status).toBe("signedOut");
			await gone(key);
		},
	);

	it("the device engine's key cannot be destroyed: that is said too, and tried again", async () => {
		await signedIn();
		world.wipeEngine.mockRejectedValue(new Error("keystore"));
		expect(await signOut(true)).toBe("left");
		world.wipeEngine.mockClear();
		world.wipeEngine.mockResolvedValue(undefined);
		await launch();
		expect(world.wipeEngine).toHaveBeenCalledTimes(1);
		await launch();
		expect(world.wipeEngine).toHaveBeenCalledTimes(1);
	});

	it("nobody can say whose session it is: it ends, says that data may be left, and no account is touched", async () => {
		const key = await signedIn();
		await world.store.setSignedIn(null);
		world.me = async () => Promise.reject(new Error("offline"));
		await launch(5000);
		expect(live.state).toMatchObject({ status: "signedIn", me: null });
		expect(await signOut()).toBe("left");
		expect(secrets().get(TOKEN) || null).toBeNull();
		expect(keyItem(MINE)).toBe(key);
		expect(held(MINE)).toContain(UNSENT);
		theirsStand();
	});

	it("what another account's leaving left undone is done without the token and the keys of whoever is signed in now", async () => {
		await signedIn();
		const key = keyItem(OTHER) ?? "";
		const { failing } = world.phone.secrets;
		world.refuse.remove = true;
		Object.assign(failing, { set: true, delete: true });
		await world.store.destroyAccount(OTHER).catch(() => undefined);
		Object.assign(failing, { set: false, delete: false });
		world.refuse = {};
		await launch();
		expect([...secrets().values()]).not.toContain(key);
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(secrets().get(TOKEN)).toBe("t");
		expect(secrets().has(KEYS_ITEM)).toBe(true);
		expect(held(MINE)).toContain(UNSENT);
	});

	it("a token that still cannot be destroyed at the next start opens nothing", async () => {
		await signedIn();
		const mend = refusing(TOKEN);
		expect(await signOut(true)).toBe("left");
		await launch();
		expect(secrets().get(TOKEN)).toBe("t");
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		expect(files4()).toHaveLength(2);
		mend();
		await launch();
		expect(secrets().get(TOKEN) || null).toBeNull();
	});

	it("also after Change server: the old server's token goes at the next start", async () => {
		await signedIn();
		const mend = refusing(TOKEN);
		expect(await signOut(true)).toBe("left");
		await doing(async () => server.disconnect());
		expect(secrets().get(TOKEN)).toBe("t");
		mend();
		await launch();
		expect(live.baseUrl).toBeNull();
		expect(secrets().get(TOKEN) || null).toBeNull();
	});
});

describe("the screen for an account whose store does not open", () => {
	const shut = async () => {
		const key = await signedIn();
		world.refuse.open = fileOf(world.phone, MINE);
		await launch();
		expect(live.state.status).toBe("notReady");
		return key;
	};

	it("asks about this account only, and a yes takes this account only", async () => {
		const key = await shut();
		const { text, buttons } = await press();
		// Nor can anybody say here whether the account is protected.
		expect(text).toBe(
			"Your unsent changes on this phone may be lost. To get back in you need your password.",
		);
		await agree(buttons);
		// The disk still refuses the file: without its key it is nobody's.
		expect(world.alert).not.toHaveBeenCalled();
		expect(live.state).toEqual({ status: "signedOut", expired: false });
		world.refuse = {};
		await gone(key);
	});

	it("a sign-out that was not agreed to does nothing: nobody can count what is unsent", async () => {
		const key = await shut();
		expect(await signOut()).toBe("unsent");
		expect(live.state.status).toBe("notReady");
		expect(keyItem(MINE)).toBe(key);
	});

	it("without a yes nothing is touched, and the app opens once the store does", async () => {
		await shut();
		const before = [held(MINE), held(MINE, "cache"), keyItem(MINE)];
		await press();
		await wait(3000);
		world.refuse = {};
		await wait(1000);
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(held(MINE)).toEqual(before[0]);
		expect(keyItem(MINE)).toBe(before[2]);
		expect(secrets().has(KEYS_ITEM)).toBe(true);
	});

	it("a store that opens while the question is up: the yes still holds", async () => {
		const key = await shut();
		const { buttons } = await press();
		world.refuse = {};
		await wait(1500);
		expect(live.state.status).toBe("signedIn");
		await agree(buttons);
		await gone(key);
	});

	it("a key that reads as nothing once: the account waits for it, and has lost nothing", async () => {
		await signedIn();
		const { get } = world.phone.secrets;
		const name = [...secrets()].find(([, v]) => v === keyItem(MINE))?.[0];
		let silent = true;
		world.phone.secrets.get = async (n) =>
			silent && n === name ? null : get(n);
		await launch();
		expect(live.state.status).toBe("notReady");
		expect(secrets().get(TOKEN)).toBe("t");
		silent = false;
		await wait(1000);
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(held(MINE)).toContain(UNSENT);
	});

	it("a key that is gone for good: the person decides, and signs in anew", async () => {
		const key = await signedIn();
		for (const [name, value] of [...secrets()])
			if (value === key) secrets().delete(name);
		await launch();
		await wait(3000);
		expect(live.state.status).toBe("notReady");
		expect(files4()).toHaveLength(4);
		await agree((await press()).buttons);
		await gone(key);
	});

	it("on Android, where nothing may mean unreadable, a sign-in to an account with files and no key writes over nothing: the same screen asks first", async () => {
		const key = await signedIn();
		world.missingIsGone = false;
		await doing(async () => live.endSession());
		for (const [name, value] of [...secrets()])
			if (value === key) secrets().delete(name);
		await launch();
		const before = files4();
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		await wait(100);
		expect(live.state.status).toBe("notReady");
		expect(files4()).toEqual(before);
		expect(keyItem(MINE)).toBeUndefined();
		await agree((await press()).buttons);
		await gone(key);
	});
});

describe("signing in again while signed in (turning protection on)", () => {
	it.each(["rejected", "unreachable"])(
		"%s: nothing changed, also at the next start without a network",
		async (reason) => {
			await signedIn();
			world.signIn.mockResolvedValue({ status: "error", reason });
			await doing(async () => {
				await live.signIn("ana@example.com", "typed");
			});
			expect(live.state).toMatchObject({ status: "signedIn", me: ME });
			world.me = async () => Promise.reject(new Error("offline"));
			await launch(5000);
			expect(live.state).toMatchObject({ status: "signedIn", me: ME });
			expect(await live.unsyncedCount()).toBe(1);
		},
	);

	const again = () =>
		doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
	const ended = () => world.endSession.mock.calls.map(([token]) => token);
	/** Notifications are on for this phone. */
	const turnedOn = async () => {
		world.push.supported = true;
		await createEnabledStore(live.local?.store.durable as KeyValueStore).set({
			baseUrl: BASE,
			meId: ME.id,
		});
	};

	it("ends the session it had, once the new one stands", async () => {
		await signedIn();
		let had: string | undefined;
		world.endSession.mockImplementation(async () => {
			had = secrets().get(TOKEN);
			return undefined;
		});
		await again();
		await wait(50);
		expect(ended()).toEqual(["t"]);
		expect(had).toBe("t2");
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		// Nobody is told twice, now or at the sign-out.
		expect(await signOut(1)).toBe("done");
		expect(ended()).toEqual(["t"]);
	});

	it("a server that did not hear of it changes nothing here, and is told again at the sign-out", async () => {
		await signedIn();
		world.endSession.mockRejectedValue(new Error("offline"));
		await again();
		await wait(50);
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(ended()).toEqual(["t"]);
		// Also after the app was closed in between.
		await launch();
		world.endSession.mockClear();
		world.endSession.mockResolvedValue(undefined);
		expect(await signOut(1)).toBe("done");
		expect(ended()).toEqual(["t"]);
	});

	it("a sign-out that reaches nobody leaves no token of either session on the phone", async () => {
		await signedIn();
		world.endSession.mockRejectedValue(new Error("offline"));
		await again();
		expect(await signOut(1)).toBe("done");
		expect([...secrets().values()].join()).not.toMatch(/"t2?"|^t2?$/);
		expect(
			[...secrets().keys()].filter((k) => /bearer|replaced/.test(k)),
		).toEqual([]);
	});

	it.each([
		{ status: "twoFactor" },
		{ status: "error", reason: "invalidCredentials" },
	])("$status: the session it has goes on", async (step) => {
		await signedIn();
		await turnedOn();
		world.signIn.mockResolvedValue(step);
		await again();
		await wait(50);
		expect(ended()).toEqual([]);
		expect(world.push.register).not.toHaveBeenCalled();
		// It is not kept aside either: a start that cannot read the token would
		// take it for one that nobody uses.
		expect([...secrets().keys()].filter((k) => /replaced/.test(k))).toEqual([]);
		const real = world.phone.secrets.get;
		world.phone.secrets.get = async (k) => {
			if (k === TOKEN) throw new Error("keystore");
			return real(k);
		};
		await launch();
		await wait(100);
		expect(ended()).toEqual([]);
		expect(secrets().get(TOKEN)).toBe("t");
	});

	describe("with notifications", () => {
		it("this phone is registered under the new session before the old one ends", async () => {
			await signedIn();
			await turnedOn();
			const order: string[] = [];
			world.push.register.mockImplementation(async () => {
				order.push(`register with ${secrets().get(TOKEN)}`);
				await new Promise((done) => setTimeout(done, 20));
				order.push("registered");
				return { id: "device" };
			});
			world.endSession.mockImplementation(async (token) => {
				order.push(`end ${token}`);
				return undefined;
			});
			await again();
			await wait(100);
			expect(order).toEqual(["register with t2", "registered", "end t"]);
		});

		it.each([
			["fails", async () => Promise.reject(new Error("offline"))],
			["hangs", () => new Promise<never>(() => undefined)],
		])(
			"a registration that %s keeps the old session no longer than 3 seconds",
			async (_how, answer) => {
				await signedIn();
				await turnedOn();
				world.push.register.mockImplementation(answer);
				await again();
				await wait(3300);
				expect(world.push.register).toHaveBeenCalledTimes(1);
				expect(ended()).toEqual(["t"]);
				expect(live.state).toMatchObject({ status: "signedIn", me: ME });
			},
		);

		it("an address that comes once somebody else is signed in registers nobody", async () => {
			await signedIn();
			await turnedOn();
			let arrives = (_token: string) => {};
			world.push.token = () =>
				new Promise((done) => {
					arrives = done;
				});
			await again();
			await wait(50);
			await doing(async () => live.endSession());
			world.me = async () => ({ id: "u3", name: "Bo" });
			world.newToken = "bos-token";
			await doing(async () => {
				await live.signIn("bo@example.com", "typed");
			});
			expect(live.state).toMatchObject({ me: { id: "u3" } });
			await doing(async () => arrives("ab".repeat(32)));
			await wait(50);
			expect(world.push.register).not.toHaveBeenCalled();
		});

		it("nothing is registered where they are off, or where no session was replaced", async () => {
			await signedIn();
			world.push.supported = true;
			await again();
			await wait(100);
			expect(ended()).toEqual(["t"]);
			expect(world.push.register).not.toHaveBeenCalled();
			await turnedOn();
			await launch();
			await wait(100);
			expect(world.push.register).not.toHaveBeenCalled();
		});
	});

	describe("a session it could not end", () => {
		const KEPT = () => [...secrets().keys()].filter((k) => /replaced/.test(k));
		const hangs = () => new Promise<never>(() => undefined);
		/** Signed in again, with the session before it still alive on the server. */
		async function leftOver() {
			await signedIn();
			world.endSession.mockRejectedValue(new Error("offline"));
			await again();
			await wait(50);
			expect(KEPT()).toHaveLength(1);
			world.endSession.mockClear();
		}

		it.each([
			["and it is told", async () => undefined],
			[
				"and it does not hear of it",
				async () => Promise.reject(new Error("x")),
			],
		])(
			"is ended and forgotten when the server ends the new one, %s",
			async (_how, answer) => {
				await leftOver();
				world.endSession.mockImplementation(answer);
				await doing(async () => live.endSession());
				await wait(100);
				expect(ended()).toEqual(["t"]);
				expect(KEPT()).toEqual([]);
				expect(await held(MINE)).toContain(UNSENT);
			},
		);

		it("is ended at the next start, which does not wait for that", async () => {
			await leftOver();
			world.endSession.mockImplementation(hangs);
			const from = Date.now();
			await launch();
			expect(live.state).toMatchObject({ status: "signedIn", me: ME });
			expect(Date.now() - from).toBeLessThan(2000);
			expect(ended()).toEqual(["t"]);
			world.endSession.mockResolvedValue(undefined);
			await launch();
			await wait(50);
			expect(KEPT()).toEqual([]);
			expect(secrets().get(TOKEN)).toBe("t2");
		});

		it("goes at a start with nobody signed in too: the app died before it was told", async () => {
			await leftOver();
			secrets().delete(TOKEN);
			await launch();
			await wait(100);
			expect(live.state.status).toBe("signedOut");
			expect(ended()).toEqual(["t"]);
			expect(KEPT()).toEqual([]);
		});

		it("does not hold up a sign-out that nobody answers", async () => {
			await leftOver();
			world.endSession.mockImplementation(hangs);
			let out: SignedOut | undefined;
			await doing(async () => {
				void live.signOut({ discardUnsynced: 1 }).then((end) => {
					out = end;
				});
			});
			await wait(4900);
			expect(out).toBeUndefined();
			await wait(200);
			expect(out).toBe("done");
			expect(KEPT()).toEqual([]);
		});

		it.each(["is not JSON", "does not come out of the keystore"])(
			"that %s keeps no account from leaving, and costs none",
			async (how) => {
				await leftOver();
				const [name = ""] = KEPT();
				const real = world.phone.secrets.get;
				if (how === "is not JSON") secrets().set(name, "{no");
				else
					world.phone.secrets.get = async (k) => {
						if (k === name) throw new Error("keystore");
						return real(k);
					};
				secrets().set(TOKEN, "t3");
				await launch();
				expect(live.state).toMatchObject({ status: "signedIn", me: ME });
				expect(held(MINE)).toContain(UNSENT);
				world.endSession.mockResolvedValue(undefined);
				await again();
				await wait(50);
				expect(live.state).toMatchObject({ status: "signedIn", me: ME });
				// Signing in again still ends the one before, if that can be kept aside.
				if (how === "is not JSON") expect(ended()).toEqual(["t3"]);
				expect(await signOut(1)).toBe("done");
				expect(KEPT()).toEqual([]);
			},
		);
	});

	it("the profile that does not come after the server's yes costs no session", async () => {
		await signedIn();
		world.me = async () => Promise.reject(new Error("offline"));
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(secrets().get(TOKEN)).toBe("t2");
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	});
});

describe("a session the server ends", () => {
	it.each([
		[
			"while the app runs",
			async () => {
				world.me = unauthorized;
				await doing(async () => live.refreshMe());
				await doing(async () => live.endSession());
			},
		],
		[
			"before the app opens",
			async () => {
				world.me = unauthorized;
				await launch();
			},
		],
	])(
		"%s keeps the key, the files and the queue for the next sign-in",
		async (_when, end) => {
			const key = await signedIn();
			await end();
			expect(live.state.status).toBe("signedOut");
			expect(secrets().get(TOKEN) || null).toBeNull();
			expect(keyItem(MINE)).toBe(key);
			expect(held(MINE)).toContain(UNSENT);
			expect(held(MINE)).toContain(`protected:${MINE}:action:1`);
			// What the server can answer again is emptied, as before.
			expect(held(MINE, "cache")).not.toContain(`cache:${MINE}:home`);
			// It is there for as long as nobody comes back.
			await launch();
			expect(live.state).toEqual({ status: "signedOut", expired: false });
			expect(held(MINE)).toContain(UNSENT);
			world.me = async () => ME;
			await doing(async () => {
				await live.signIn("ana@example.com", "typed");
			});
			expect((await live.local?.outbox.all())?.map((e) => e.clientId)).toEqual([
				"mine",
			]);
			theirsStand();
		},
	);

	it("another person signs in on the phone: the first one's changes wait in their own file", async () => {
		const key = await signedIn();
		await doing(async () => live.endSession());
		world.me = async () => ({ id: "u3", name: "Bo" });
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		expect(await live.local?.outbox.all()).toEqual([]);
		// Bo leaves, and says yes to losing what is unsent.
		await live.local?.outbox.enqueue(create("bo"));
		expect(await signOut(true)).toBe("done");
		expect(keyItem(MINE)).toBe(key);
		expect(held(MINE)).toContain(UNSENT);
		theirsStand();
	});

	it.each([
		["signed out", () => signOut(true)],
		[
			"was signed out by the server, with changes waiting",
			() => doing(async () => live.endSession()),
		],
	])(
		"an answer that comes for the one who %s says nothing about who signed in since",
		async (how, end) => {
			await signedIn();
			let answer: (me: unknown) => void = () => undefined;
			world.me = () =>
				new Promise((done) => {
					answer = done;
				});
			await doing(async () => void live.refreshMe());
			await wait(50);
			await end();
			expect(live.state.status).toBe("signedOut");

			world.me = async () => ({ id: "u3", name: "Bo" });
			await doing(async () => void live.signIn("bo@example.com", "typed"));
			await wait(50);
			await doing(async () => answer(ME));
			await wait(200);
			expect(live.state).toMatchObject({
				status: "signedIn",
				me: { id: "u3" },
			});
			expect(await startStore(world.phone).signedInAs()).toMatchObject({
				meId: "u3",
				token: tokenTag("t2"),
			});
			expect(await live.local?.outbox.all()).toEqual([]);
			if (how !== "signed out") expect(held(MINE)).toContain(UNSENT);
		},
	);

	it("a token that is replaced while the profile is asked for is never written down for the wrong person", async () => {
		const { createTokenStore } = tokenStore;
		let replaced = 0;
		const made = jest
			.spyOn(tokenStore, "createTokenStore")
			.mockImplementation((baseUrl) => {
				const real = createTokenStore(baseUrl);
				// The first look still finds the old one.
				return {
					...real,
					get: async () => (replaced && replaced++ > 1 ? "t2" : real.get()),
				};
			});
		await signedIn();
		world.me = async () => ({ id: "u3", name: "Bo" });
		replaced = 1;
		await doing(async () => live.refreshMe());
		await wait(200);
		replaced = 0;
		made.mockRestore();
		expect(live.state).toMatchObject({ me: ME });
		expect(await startStore(world.phone).signedInAs()).toMatchObject({
			meId: ME.id,
			token: tokenTag("t"),
		});
	});

	it("somebody else's sign-in that is cut off never opens the first one's account with the new token", async () => {
		await signedIn();
		// The token went, and what says whose it was could not be taken out.
		secrets().delete(TOKEN);
		await launch();
		expect(live.state.status).toBe("signedOut");
		world.me = () => new Promise(() => {});
		await doing(async () => void live.signIn("bo@example.com", "typed"));
		expect(secrets().get(TOKEN)).toBe("t2");
		world.me = async () => Promise.reject(new Error("offline"));
		await launch(5000);
		expect(live.state).toMatchObject({ status: "signedIn", me: null });
		expect(live.local).toBeNull();
		expect(held(MINE)).toContain(UNSENT);
	});

	it("a 401 for what an earlier session asked does not end the one there is now", async () => {
		await signedIn();
		const answers: ((r: Response) => void)[] = [];
		const real = global.fetch;
		global.fetch = (() =>
			new Promise((resolve) => answers.push(resolve))) as typeof fetch;
		const call = world.clientOptions?.fetch?.(
			new Request("https://srv.example/x"),
			undefined,
			{ path: ["expenses", "list"], context: {} },
		);
		await signOut(true);
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		await doing(async () => {
			answers[0]?.(new Response(null, { status: 401 }));
			await call;
		});
		global.fetch = real;
		expect(live.state.status).toBe("signedIn");
		expect(secrets().get(TOKEN)).toBe("t2");
	});
});

describe("deleting the account", () => {
	const remove = (work: () => Promise<void>) =>
		doing(async () => {
			await live.deleteAccount(work).catch(() => undefined);
		});

	it("takes the account off this phone once the server has said yes", async () => {
		const key = await signedIn();
		await remove(async () => undefined);
		expect(world.serverSignOut).toHaveBeenCalled();
		await gone(key);
	});

	it("a 401 that ends the session before the yes arrives does not keep the data", async () => {
		const key = await signedIn();
		let yes = () => {};
		let out: Promise<SignedOut> | undefined;
		await doing(async () => {
			out = live.deleteAccount(() => new Promise((resolve) => (yes = resolve)));
		});
		await doing(async () => live.endSession());
		expect(live.state.status).toBe("signedOut");
		expect(keyItem(MINE)).toBe(key);
		await doing(async () => {
			yes();
			await out;
		});
		expect(await out).toBe("done");
		expect(keyItem(MINE)).toBe(LEFT);
		await gone(key);
	});

	it.each([
		["no answer", new Error("Network request failed")],
		["an answer that says nothing", { status: 503 }],
		["a refusal", { status: 400 }],
	])(
		"%s: nothing is noted or removed; new changes and a later 401 lose nothing, and a sign-out then takes it all",
		async (_what, answer) => {
			const key = await signedIn();
			const rows = [held(MINE), startStore(world.phone)] as const;
			await remove(async () => Promise.reject(answer));
			expect(live.state.status).toBe("signedIn");
			expect(held(MINE)).toEqual(rows[0]);
			expect(await rows[1].leftAccounts()).toEqual([]);
			await live.local?.outbox.enqueue(create("later"));
			world.me = unauthorized;
			await launch();
			expect(live.state).toEqual({ status: "signedOut", expired: true });
			world.me = async () => ME;
			await doing(async () => {
				await live.signIn("ana@example.com", "typed");
			});
			expect((await live.local?.outbox.all())?.map((e) => e.clientId)).toEqual([
				"mine",
				"later",
			]);
			expect(await signOut(true)).toBe("done");
			await gone(key);
		},
	);
});

/** A phone of its own for each step the app dies at, until `work` outlives them all. */
async function dyingAtEachStep(
	work: () => Promise<unknown>,
	check: (key: string) => Promise<void>,
) {
	let steps = 0;
	for (let at = 1, dead = true; dead; at += 1) {
		const key = await signedIn();
		world.death = { at, steps: 0 };
		await work();
		await wait(6000);
		dead = world.death.steps >= at;
		steps = world.death.steps;
		await launch();
		await check(key);
	}
	expect(steps).toBeGreaterThan(12);
}

describe("whichever step the app dies at", () => {
	it("a sign-in after a sign-out keeps its token, once the server gave one", async () => {
		let steps = 0;
		for (let at = 1, dead = true; dead; at += 1) {
			await signedIn();
			expect(await signOut(true)).toBe("done");
			world.death = { at, steps: 0 };
			await doing(async () => {
				await live.signIn("ana@example.com", "typed").catch(() => undefined);
			});
			await wait(100);
			steps = world.death.steps;
			dead = steps >= at;
			const token = secrets().get(TOKEN) || null;
			await launch();
			expect(live.state.status).toBe(token ? "signedIn" : "signedOut");
			theirsStand();
		}
		expect(steps).toBeGreaterThan(12);
	}, 120_000);

	it.each([
		["a confirmed discard", () => signOut(true)],
		[
			"a sign-out with nothing unsent",
			async () => {
				await live.local?.outbox.discard("mine").catch(() => undefined);
				await signOut();
			},
		],
		[
			"an account the server deleted",
			() =>
				doing(async () => {
					await live
						.deleteAccount(async () => {
							world.me = unauthorized;
						})
						.catch(() => undefined);
				}),
		],
	])(
		"%s has destroyed the key, or has not begun",
		async (_kind, work) => {
			await dyingAtEachStep(work, async (key) => {
				theirsStand();
				if (keyItem(MINE) === key) {
					// It died before its first step on this phone: nothing is lost, and the person can say it again.
					expect(held(MINE).length).toBeGreaterThan(0);
					world.me = async () => ME;
					if (live.state.status !== "signedIn")
						await doing(async () => {
							await live.signIn("ana@example.com", "typed");
						});
					expect(await signOut(true)).toBe("done");
				}
				expect(live.state.status).toBe("signedOut");
				world.me = async () => ME;
				await gone(key);
			});
		},
		120_000,
	);

	it("a session the server ends keeps the queue", async () => {
		await dyingAtEachStep(
			() => doing(async () => live.endSession()),
			async (key) => {
				expect(keyItem(MINE)).toBe(key);
				expect(held(MINE)).toContain(UNSENT);
				theirsStand();
			},
		);
	}, 120_000);
});

describe("a phone with the plain file of an earlier build", () => {
	const old = {
		"app:first-run": "2026-10-01",
		[`cache:${BASE}:me`]: JSON.stringify({ schema: 1, data: ME }),
		[UNSENT]: "{}",
		[THEIRS[0] ?? ""]: "{}",
		[THEIRS[1] ?? ""]: "{}",
	};
	const upgraded = async () => {
		await newPhone();
		for (const file of files()) world.phone.deps.deleteFile(file);
		secrets().delete("retrospend.device.key");
		secrets().set(TOKEN, "t");
		seedPlain(world.dir, old);
	};

	it("opens signed in, offline too, with each account's changes in its own files", async () => {
		await upgraded();
		world.me = async () => Promise.reject(new Error("offline"));
		await launch();
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(held(MINE)).toEqual([UNSENT]);
		theirsStand();
	});

	it("the old build was used again, by somebody else: that is who is signed in now, offline too, and nobody's changes are lost", async () => {
		await signedIn();
		seedPlain(world.dir, {
			"app:first-run": "2026-11-01",
			[`cache:${BASE}:me`]: JSON.stringify({
				schema: 1,
				data: { id: "u2", name: "Bo" },
			}),
			[`outbox:${OTHER}:0000000001:bos`]: "{}",
		});
		secrets().set(TOKEN, "bos-token");
		world.me = async () => Promise.reject(new Error("offline"));
		await launch(5000);
		expect(live.state).toMatchObject({
			status: "signedIn",
			me: { id: "u2", name: "Bo" },
		});
		expect(held(OTHER).filter((k) => k.startsWith("outbox:"))).toEqual([
			`outbox:${OTHER}:0000000001:theirs`,
			`outbox:${OTHER}:0000000003:bos`,
		]);
		expect(held(MINE)).toContain(UNSENT);
		expect(files()).not.toContain("ExpoSQLiteStorage");
	});

	it("a full disk before the move: the person can leave, and the others move later", async () => {
		await upgraded();
		world.refuse.full = "new rows";
		await launch();
		expect(live.state.status).toBe("notReady");
		await agree((await press()).buttons);
		expect(world.alert).not.toHaveBeenCalled();
		world.refuse = {};
		await launch();
		expect(live.state.status).toBe("signedOut");
		theirsStand();
		expect(live.baseUrl).toBe(BASE);
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(await live.local?.outbox.all()).toEqual([]);
	});
});

describe("what outlives an account on this phone", () => {
	it("that it was seen protected: a server that says OFF at the next sign-in is not believed", async () => {
		await signedIn();
		world.me = async () => ({ ...ME, protection: "ON" });
		await launch();
		expect([...secrets().values()]).toContain("ON");
		expect(await signOut(true)).toBe("done");
		// The next sign-in, in a new run of the app.
		const { createProtectionState } = jest.requireActual("@/protection/state");
		const { secureStore } = require("@/lib/secure-store");
		const next = createProtectionState(secureStore);
		expect(await next.learn(MINE, { protection: "OFF" })).toBe("protected");
		world.me = async () => ({ ...ME, protection: "OFF" });
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(live.state.status).toBe("signedIn");
		expect(await protectionState.load(MINE)).toBe("protected");
	});

	it("that its email signs in with a derived secret: a server that says it does not is refused", async () => {
		const { deviceRecords } = jest.requireActual("./device-records");
		const { resolveSignInSecret } = jest.requireActual("./sign-in-secret");
		const { secureStore } = require("@/lib/secure-store");
		const account = { baseUrl: BASE, email: "ana@example.com" };
		await signedIn();
		await deviceRecords(account, { store: secureStore }).seen.set();
		expect(await signOut(true)).toBe("done");
		const answer = await resolveSignInSecret({
			...account,
			password: "typed",
			prelogin: async () => ({ signIn: "old", kdf: null }),
		});
		// An address the phone does not know gets "notMoved" for the same answer.
		expect(answer).toEqual({ ok: false, reason: "protectionRefused" });
	});
});
