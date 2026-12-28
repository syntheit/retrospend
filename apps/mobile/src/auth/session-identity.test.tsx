import "../../test/phone";
import { create } from "@/data/outboxFixtures";
import { accountScope } from "@/data/scope";
import {
	accountTag,
	createProtectionState,
	protectionState,
} from "@/protection/state";
import {
	BASE,
	doing,
	held,
	KEYS_ITEM,
	launch,
	live,
	ME,
	MINE,
	newPhone,
	OTHER,
	secrets,
	storedKeys,
	TOKEN,
	wait,
	world,
} from "../../test/phone";
import { startStore } from "../../test/storeDisk";
import { forgetAccount } from "./device-records";
import { withDerivedSecret } from "./sign-in-secret";
import { tokenTag } from "./token-store";

jest.mock("../../modules/app-cover", () => ({
	AppCover: { set: () => undefined },
}));

// Whose the session is (token-owner.ts), over the real session, store and
// client: a server that names another account for a session it did not just
// open moves nobody, and what an honest phone is told stays believed.

const EVER_ON = "retrospend_protection_ever";
const STRANGER = { ...ME, id: "u2", protection: "OFF" };
const says = (me: object) => {
	world.me = async () => me;
};
const note = () => startStore(world.phone).signedInAs();
const deviceStore = () => startStore(world.phone);

/** Ana's phone: signed in, protected, with her keys and a change that was not sent. */
async function protectedPhone() {
	await newPhone();
	secrets().set(TOKEN, "t");
	says({ ...ME, protection: "ON" });
	await launch();
	expect(await note()).toEqual({
		baseUrl: BASE,
		meId: ME.id,
		token: tokenTag("t"),
	});
	expect(protectionState.peek(MINE)).toBe("protected");
	await live.local?.outbox.enqueue(create("mine"));
	secrets().set(KEYS_ITEM, storedKeys());
	await launch();
}
/** Nothing of Ana's moved: her account, keys, note and change, and nothing of the stranger's was made. */
async function stayed() {
	expect(live.state).toMatchObject({ status: "signedIn", me: { id: ME.id } });
	expect(live.local?.outbox.scope).toBe(MINE);
	expect(secrets().get(KEYS_ITEM)).toBeTruthy();
	expect(await note()).toMatchObject({ meId: ME.id, token: tokenTag("t") });
	expect(protectionState.peek(MINE)).toBe("protected");
	expect(held(MINE).some((key) => key.startsWith("outbox:"))).toBe(true);
	expect(held(OTHER)).toEqual([]);
}

it("the session's own read cache keeps no answer of a protected account, and those of another one", async () => {
	const homes = () =>
		held(MINE, "cache").filter((key) => key.endsWith(":home"));
	const write = () => live.local?.cache.write("home", 1, { title: "Bread" });
	await newPhone();
	secrets().set(TOKEN, "t");
	// An account no other test had protected: the state is kept for the file.
	const plain = accountScope(BASE, "plain-cache");
	says({ ...ME, id: "plain-cache" });
	await launch();
	await write();
	expect(held(plain, "cache").some((key) => key.endsWith(":home"))).toBe(true);
	await protectedPhone();
	await write();
	expect(homes()).toEqual([]);
});

describe("a server that names another account, with protection off, for the session there is", () => {
	it("at a start: the phone stays on its account, offline, with the keys", async () => {
		await protectedPhone();
		says(STRANGER);
		await launch();
		await wait(100);
		await stayed();
		expect(live.state).toMatchObject({ offline: true });
		expect(world.signIn).not.toHaveBeenCalled();
	});

	it("after a saved setting: nothing changes", async () => {
		await protectedPhone();
		says(STRANGER);
		await doing(async () => live.refreshMe());
		await wait(100);
		await stayed();
	});

	it("is believed again once it names the right one", async () => {
		await protectedPhone();
		says(STRANGER);
		await launch();
		says({ ...ME, name: "Ana Maria", protection: "ON" });
		await doing(async () => live.refreshMe());
		expect(live.state).toMatchObject({
			offline: false,
			me: { id: ME.id, name: "Ana Maria" },
		});
	});

	it("nor for an account without protection", async () => {
		await newPhone();
		secrets().set(TOKEN, "t");
		await launch();
		says(STRANGER);
		await launch();
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
	});

	it("when the person types the password in the app: they stay who they are, also at the next start", async () => {
		await protectedPhone();
		says(STRANGER);
		let step: unknown;
		await doing(async () => {
			step = await live.signIn("ana@example.com", "typed");
		});
		expect(step).toEqual({ status: "error", reason: "network" });
		await stayed();
		// Her session is the one from before, and the other one ends.
		expect(secrets().get(TOKEN)).toBe("t");
		await wait(100);
		expect(world.endSession.mock.calls).toEqual([["t2"]]);
		await launch();
		await wait(100);
		await stayed();
	});
});

describe("a sign-in in the app whose profile never came", () => {
	const BO = { id: "u3", name: "Bo", protection: "OFF" };
	/** Bo, without protection, on a phone where Ana's account was protected. */
	async function bosPhone() {
		await protectedPhone();
		await doing(async () => live.endSession());
		says(BO);
		world.newToken = "b1";
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		world.newToken = "b2";
		world.me = async () => Promise.reject(new Error("offline"));
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		expect(secrets().get(TOKEN)).toBe("b2");
		expect(live.state).toMatchObject({ me: { id: "u3" } });
	}
	const isBos = async (name: string) => {
		expect(live.state).toMatchObject({
			offline: false,
			me: { id: "u3", name },
		});
		expect(await note()).toMatchObject({ meId: "u3", token: tokenTag("b2") });
	};

	it("the person goes on in the same run once the server answers", async () => {
		await bosPhone();
		says({ ...BO, name: "Bo 2" });
		await doing(async () => live.refreshMe());
		await isBos("Bo 2");
	});

	it("and at the next start", async () => {
		await bosPhone();
		says({ ...BO, name: "Bo 2" });
		await launch();
		await wait(100);
		await isBos("Bo 2");
	});

	it("and no other account is taken for the one the app shows, also where none was ever protected", async () => {
		await newPhone();
		secrets().set(TOKEN, "t");
		// An account no other test had protected: the state is kept for the file.
		says({ ...ME, id: "plain" });
		await launch();
		world.me = async () => Promise.reject(new Error("offline"));
		await doing(async () => {
			await live.signIn("ana@example.com", "typed");
		});
		expect(secrets().get(TOKEN)).toBe("t2");
		expect(secrets().has(EVER_ON)).toBe(false);
		says(STRANGER);
		await doing(async () => live.refreshMe());
		expect(live.state).toMatchObject({ me: { id: "plain" } });
	});
});

describe("a phone on which nothing says whose the session is", () => {
	it.each([
		["cached", true],
		["not cached", false],
	])(
		"kept ON by an older build, which left no mark and no token in its note: it stays, with the profile %s",
		async (_what, cached) => {
			await protectedPhone();
			if (!cached) {
				const store = await deviceStore().createAccount(MINE);
				await store.cache.delete(`cache:${MINE}:me`);
			}
			await deviceStore().setSignedIn({ baseUrl: BASE, meId: ME.id });
			secrets().delete(EVER_ON);
			says(STRANGER);
			await launch();
			await wait(100);
			expect(live.state).toMatchObject({
				status: "signedIn",
				offline: true,
				me: cached ? { id: ME.id } : null,
			});
			expect(await note()).toMatchObject({ meId: ME.id });
			expect(held(OTHER)).toEqual([]);
		},
	);

	it("that ever held a protected account asks for the sign-in, and keeps the changes", async () => {
		await protectedPhone();
		await deviceStore().setSignedIn(null);
		says(STRANGER);
		await launch();
		await wait(100);
		expect(live.state).toEqual({ status: "signedOut", expired: true });
		expect(held(OTHER)).toEqual([]);
		expect(held(MINE).some((key) => key.startsWith("outbox:"))).toBe(true);
	});

	it("goes on by itself when the answer names an account it knows as protected", async () => {
		await protectedPhone();
		await deviceStore().setSignedIn(null);
		says({ ...ME, protection: "OFF" });
		await launch();
		await wait(100);
		expect(await note()).toMatchObject({ meId: ME.id, token: tokenTag("t") });
		expect(live.state).toMatchObject({ status: "signedIn", me: { id: ME.id } });
		expect(protectionState.peek(MINE)).toBe("protected");
	});

	it("does not move when the keystore cannot say whether one was protected", async () => {
		await protectedPhone();
		await deviceStore().setSignedIn(null);
		const everOn = jest
			.spyOn(protectionState, "everOn")
			.mockRejectedValue(new Error("locked"));
		says(STRANGER);
		await launch();
		await wait(100);
		expect(everOn).toHaveBeenCalled();
		expect(live.state).toMatchObject({ offline: true, me: null });
		expect(held(OTHER)).toEqual([]);
	});

	it.each([
		["the older build's note", { baseUrl: BASE, meId: ME.id }],
		["no note at all", null],
	])(
		"never saw a protected account: the first start after the update is an ordinary one, with %s",
		async (_what, older) => {
			await newPhone();
			secrets().set(TOKEN, "t");
			await launch();
			await deviceStore().setSignedIn(older);
			await launch();
			await wait(100);
			expect(live.state).toMatchObject({
				status: "signedIn",
				offline: false,
				me: ME,
			});
			expect(await note()).toMatchObject({ token: tokenTag("t") });
			expect(secrets().has(EVER_ON)).toBe(false);
		},
	);

	it("an ordinary person on a phone where somebody else was protected stays signed in after the update", async () => {
		await protectedPhone();
		await doing(async () => live.endSession());
		says({ id: "u3", name: "Bo" });
		await doing(async () => {
			await live.signIn("bo@example.com", "typed");
		});
		await deviceStore().setSignedIn({ baseUrl: BASE, meId: "u3" });
		await launch();
		await wait(100);
		expect(live.state).toMatchObject({ offline: false, me: { id: "u3" } });
		expect(await note()).toMatchObject({ meId: "u3", token: tokenTag("t2") });
	});
});

describe("a server that ends the session and names another account at the sign-in", () => {
	const EMAIL = "ana@example.com";
	let made = 0;
	const signIn = async (email = EMAIL) => {
		let step: unknown;
		// Each session has a token of its own.
		world.newToken = `session-${++made}`;
		await doing(async () => {
			step = await live.signIn(email, "typed");
		});
		return step;
	};
	/** Another account than any test before knows, as the state is kept by account for the whole file. */
	const another = (over: object = {}) => {
		const me = { ...ME, id: `other-${++made}`, protection: "OFF", ...over };
		return { me, scope: accountScope(BASE, me.id) };
	};
	const ended = () => doing(async () => live.endSession());

	/** Ana, whose account came to be protected, or not, on this phone. */
	async function phoneOf(protection: "ON" | "OFF") {
		const ana = another({ email: EMAIL, protection });
		await newPhone();
		await launch();
		says(ana.me);
		await signIn();
		expect(live.state).toMatchObject({ me: { id: ana.me.id } });
		return ana;
	}

	it("the other one counts as protected, until the person ends that on this phone", async () => {
		await phoneOf("ON");
		await ended();
		const other = another();
		says(other.me);
		expect(await signIn(" Ana@Example.com ")).toEqual({ status: "signedIn" });
		expect(live.state).toMatchObject({ me: { id: other.me.id } });
		expect(protectionState.peek(other.scope)).toBe("protected");
		expect(protectionState.saidOff(other.scope)).toBe(true);
		// The person says so on the unlock screen (endProtection.ts): once is enough.
		await protectionState.turnedOff(other.scope);
		await ended();
		await signIn();
		expect(protectionState.peek(other.scope)).toBe("unprotected");
	});

	it("also in a new run of the app, from what the keystore kept", async () => {
		await newPhone();
		const { secureStore } = require("@/lib/secure-store");
		const state = createProtectionState(secureStore);
		const scope = accountScope(BASE, "kept");
		expect(await state.loadTagged(accountTag(scope))).toBe("unknown");
		await state.learn(scope, { protection: "ON" });
		const next = createProtectionState(secureStore);
		expect(await next.loadTagged(accountTag(scope))).toBe("protected");
		await next.turnedOff(scope);
		expect(await next.loadTagged(accountTag(scope))).toBe("unprotected");
		// ON that could not be kept is known to the run that heard it.
		const full = createProtectionState({
			getItemAsync: async () => null,
			setItemAsync: async () => Promise.reject(new Error("full")),
		});
		await full.learn(scope, { protection: "ON" });
		expect(await full.loadTagged(accountTag(scope))).toBe("protected");
	});

	it("also when what was noted of the first one cannot be told any more", async () => {
		const ana = await phoneOf("OFF");
		await ended();
		// The keystore lost the item, and no run of the app remembers it.
		secrets().set(
			[...secrets()].find(
				([, value]) => value === accountTag(ana.scope),
			)?.[0] as string,
			accountTag(accountScope(BASE, "somebody-unknown")),
		);
		const other = another();
		says(other.me);
		await signIn();
		expect(protectionState.peek(other.scope)).toBe("protected");
	});

	it("nothing it keeps after a sign-out names the account or the address", async () => {
		const ana = await phoneOf("ON");
		await doing(async () => {
			await live.signOut({ discardUnsynced: Number.POSITIVE_INFINITY });
		});
		const kept = JSON.stringify([...secrets()]);
		expect(kept).toContain("retrospend_account_");
		expect(kept).not.toContain(ana.me.id);
		expect(kept).not.toContain(EMAIL);
	});

	it("also when the address was changed on the web since", async () => {
		const ana = await phoneOf("ON");
		says({ ...ana.me, email: "new@example.com" });
		await doing(async () => live.refreshMe());
		await ended();
		const other = another();
		says(other.me);
		await signIn("new@example.com");
		expect(protectionState.peek(other.scope)).toBe("protected");
	});

	it("also when it names an account that this phone knows as not protected", async () => {
		await phoneOf("ON");
		await ended();
		const bo = another({ email: "bo@example.com" });
		says(bo.me);
		await signIn("bo@example.com");
		expect(protectionState.peek(bo.scope)).toBe("unprotected");
		await ended();
		await signIn();
		expect(protectionState.peek(bo.scope)).toBe("protected");
	});

	it("the same account, a second one and one made anew without protection sign in as ever", async () => {
		const ana = await phoneOf("ON");
		await ended();
		await signIn();
		expect(live.state).toMatchObject({ me: { id: ana.me.id } });
		await ended();
		const bo = another({ email: "bo@example.com" });
		says(bo.me);
		await signIn("bo@example.com");
		expect(protectionState.peek(bo.scope)).toBe("unprotected");
		await ended();
		const anew = another();
		says(anew.me);
		await signIn("bo@example.com");
		expect(protectionState.peek(anew.scope)).toBe("unprotected");
	});

	it("nor is one that was made anew after the deletion on this phone", async () => {
		const ana = await phoneOf("ON");
		await doing(async () => {
			await live.deleteAccount(() =>
				forgetAccount({ baseUrl: BASE, userId: ana.me.id, email: EMAIL }),
			);
		});
		const anew = another();
		says(anew.me);
		await signIn();
		expect(protectionState.peek(anew.scope)).toBe("unprotected");
	});

	it("also when the server named the address for a second account before, in a proof of its password", async () => {
		await phoneOf("ON");
		await ended();
		const bo = another({ email: "bo@example.com" });
		says(bo.me);
		await signIn("bo@example.com");
		// The app asks GET /me for the address it proves the password with.
		says({ ...bo.me, email: EMAIL });
		await signIn(EMAIL);
		expect(live.state).toMatchObject({ me: { id: bo.me.id } });
		expect(protectionState.peek(bo.scope)).toBe("unprotected");
		await ended();
		const other = another();
		says(other.me);
		await signIn();
		expect(protectionState.peek(other.scope)).toBe("protected");
	});

	it("also when it named the address for another protected account, which was turned off since", async () => {
		await phoneOf("ON");
		await ended();
		const bo = another({ email: EMAIL, protection: "ON" });
		says(bo.me);
		await signIn("bo@example.com");
		await doing(async () => live.refreshMe());
		await protectionState.turnedOff(bo.scope);
		await ended();
		const other = another();
		says(other.me);
		await signIn();
		expect(protectionState.peek(other.scope)).toBe("protected");
	});

	it("a proof in the app stays the proof of who began it, when the session ends under it", async () => {
		await phoneOf("OFF");
		const other = another();
		let answer = (_step: { status: string }) => {};
		world.signIn.mockImplementationOnce(
			() =>
				new Promise((done) => {
					answer = done;
				}),
		);
		let step: Promise<unknown> | undefined;
		await doing(async () => {
			step = live.signIn(EMAIL, "typed");
		});
		await ended();
		expect(live.state.status).toBe("signedOut");
		says(other.me);
		world.newToken = "under-it";
		await doing(async () => answer({ status: "signedIn" }));
		expect(await step).toEqual({ status: "error", reason: "network" });
		expect(live.state.status).toBe("signedOut");
		expect(secrets().get(TOKEN) || null).toBeNull();
		expect(await note()).toBeNull();
	});

	it("a proof that begins after the session ended signs nobody in", async () => {
		await phoneOf("ON");
		await ended();
		world.signIn.mockClear();
		let step: unknown;
		await doing(async () => {
			step = await withDerivedSecret("SECRET", () =>
				live.signIn("other@example.com", "SECRET"),
			);
		});
		expect(step).toEqual({ status: "error", reason: "network" });
		expect(world.signIn).not.toHaveBeenCalled();
	});

	it("a sign-in that cannot be kept so does not stand", async () => {
		await phoneOf("ON");
		await ended();
		const other = another();
		says(other.me);
		const hold = jest
			.spyOn(protectionState, "holdAsProtected")
			.mockRejectedValue(new Error("locked"));
		expect(await signIn()).toEqual({ status: "error", reason: "unknown" });
		expect(hold).toHaveBeenCalled();
		expect(live.state.status).toBe("signedOut");
		expect(secrets().get(TOKEN) || null).toBeNull();
	});
});
