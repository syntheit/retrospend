import "../../test/phone";
import {
	doing,
	files,
	keyItem,
	launch,
	live,
	ME,
	MINE,
	newPhone,
	secrets,
	TOKEN,
	world,
} from "../../test/phone";

jest.mock("../../modules/app-cover", () => ({
	AppCover: { set: () => undefined },
}));

/** Resolves when `give` is called. */
function held<T>() {
	let give: (value: T) => void = () => {};
	const promise = new Promise<T>((done) => (give = done));
	return { promise, give };
}

describe("a profile answer that arrives after a sign-out", () => {
	it("writes nothing: no account files, no key, nobody signed in", async () => {
		await newPhone();
		secrets().set(TOKEN, "t");
		await launch();
		expect(live.state).toMatchObject({ status: "signedIn", me: ME });
		expect(keyItem(MINE)).toEqual(expect.any(String));

		const answer = held<typeof ME>();
		world.me = () => answer.promise;
		const server = held<undefined>();
		world.serverSignOut.mockImplementation(() => server.promise);

		let refreshed: Promise<void> | undefined;
		let out: Promise<unknown> | undefined;
		await doing(async () => {
			refreshed = live.refreshMe();
		});
		await doing(async () => {
			out = live.signOut();
		});
		// The account is off the phone; its token waits for the server.
		expect(live.state.status).toBe("signedOut");
		expect(secrets().get(TOKEN)).toBe("t");
		const left = { files: files().sort(), key: keyItem(MINE) };

		await doing(async () => answer.give(ME));
		await doing(async () => {
			server.give(undefined);
			await out;
			await refreshed;
		});
		expect(await world.store.signedInAs()).toBeNull();
		expect({ files: files().sort(), key: keyItem(MINE) }).toEqual(left);
		expect(live.state.status).toBe("signedOut");
	});
});
