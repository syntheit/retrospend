import "../../test/phone";
import { create } from "@/data/outboxFixtures";
import { protectionState } from "@/protection/state";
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

describe("a phone on which nothing says whose the session is", () => {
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
		// An older build's note, which names no token.
		await deviceStore().setSignedIn({ baseUrl: BASE, meId: ME.id });
		const everOn = jest
			.spyOn(protectionState, "everOn")
			.mockRejectedValue(new Error("locked"));
		says(STRANGER);
		await launch();
		await wait(100);
		expect(everOn).toHaveBeenCalled();
		await stayedOffline();
	});
	const stayedOffline = async () => {
		expect(live.state).toMatchObject({
			status: "signedIn",
			offline: true,
			me: { id: ME.id },
		});
		expect(held(OTHER)).toEqual([]);
	};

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
