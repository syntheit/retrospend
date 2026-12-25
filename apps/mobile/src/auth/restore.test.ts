import type { Me } from "@retrospend/api-contract";
import { authFailureOf, isSessionEnded } from "./errors";
import {
	type FetchMe,
	openSession,
	type ProfilePort,
	restoreSession,
} from "./restore";
import type { TokenStore } from "./token-store";

const me = { id: "u1", name: "Ana" } as Me;

const NOW = "2026-10-15T15:00:00.000Z";

/** The token and the profile a phone keeps, and the end of a session that takes both. */
function phone(token: string | null, cached = false) {
	let current = token;
	let kept = cached ? me : null;
	const tokens: Pick<TokenStore, "get"> = { get: async () => current };
	const profile: ProfilePort = {
		read: async () => kept && { me: kept, fetchedAt: NOW },
		write: async (next) => {
			kept = next.me;
		},
	};
	const ended = jest.fn(async () => {
		current = null;
		kept = null;
	});
	return {
		tokens,
		profile,
		ended,
		token: () => current,
		kept: () => kept,
	};
}
function setup(token: string | null, fetchMe: FetchMe, cached = false) {
	const p = phone(token, cached);
	return {
		...p,
		run: () => restoreSession({ ...p, fetchMe: async () => fetchMe }),
	};
}

describe("restoreSession", () => {
	it("is signed out with no token", async () => {
		const s = setup(null, { ok: true, me, token: "t" });
		expect(await s.run()).toEqual({ status: "signedOut", expired: false });
	});

	it("signs in and caches the profile when the server accepts the token", async () => {
		const s = setup("t", { ok: true, me, token: "t" });
		expect(await s.run()).toEqual({
			status: "signedIn",
			me,
			offline: false,
			offlineSince: null,
		});
		expect(s.kept()).toEqual(me);
	});

	it("ends a session the server refuses, and says so", async () => {
		const s = setup("t", { ok: false, reason: "unauthorized" }, true);
		expect(await s.run()).toEqual({ status: "signedOut", expired: true });
		expect(s.ended).toHaveBeenCalledTimes(1);
		expect(s.token()).toBeNull();
	});

	it("stays signed in offline with the cached profile", async () => {
		const s = setup("t", { ok: false, reason: "offline" }, true);
		const result = await s.run();
		expect(result).toMatchObject({ status: "signedIn", me, offline: true });
		// "Offline since" shows when the cached profile was last fetched.
		expect(result).toMatchObject({ offlineSince: NOW });
		expect(s.token()).toBe("t");
	});
});

describe("openSession", () => {
	function open(
		token: string | null,
		fetchMe: () => Promise<FetchMe>,
		cached: boolean,
	) {
		const p = phone(token, cached);
		return {
			...p,
			run: () => openSession({ ...p, fetchMe, timeoutMs: 4000 }),
		};
	}

	afterEach(() => jest.useRealTimers());

	it("goes to sign-in at once with no token", async () => {
		const fetchMe = jest.fn(
			async (): Promise<FetchMe> => ({ ok: true, me, token: "t" }),
		);
		const o = open(null, fetchMe, true);
		const opening = await o.run();
		expect(opening.first).toEqual({ status: "signedOut", expired: false });
		expect(await opening.settled).toBeNull();
		expect(fetchMe).not.toHaveBeenCalled();
	});

	it("opens signed in from the cache without waiting for the server", async () => {
		const o = open("t", () => new Promise<FetchMe>(() => {}), true);
		const opening = await o.run();
		expect(opening.first).toEqual({
			status: "signedIn",
			me,
			offline: false,
			offlineSince: null,
		});
	});

	it("verifies in the background and keeps the session when the server agrees", async () => {
		const fresh = { id: "u1", name: "Ana B" } as Me;
		const o = open(
			"t",
			async () => ({ ok: true, me: fresh, token: "t" }),
			true,
		);
		const opening = await o.run();
		expect(await opening.settled).toMatchObject({
			status: "signedIn",
			me: fresh,
			offline: false,
		});
	});

	it("ends the session when the server says 401 after the optimistic open", async () => {
		const o = open(
			"t",
			async () => ({ ok: false, reason: "unauthorized" }),
			true,
		);
		const opening = await o.run();
		expect(opening.first.status).toBe("signedIn");
		expect(await opening.settled).toEqual({
			status: "signedOut",
			expired: true,
		});
		expect(o.token()).toBeNull();
	});

	it("marks the cached session offline when the server cannot be reached", async () => {
		const o = open("t", async () => ({ ok: false, reason: "offline" }), true);
		const opening = await o.run();
		expect(await opening.settled).toMatchObject({
			status: "signedIn",
			me,
			offline: true,
		});
		expect(o.token()).toBe("t");
	});

	it("waits for the server when there is no cached profile", async () => {
		const o = open("t", async () => ({ ok: true, me, token: "t" }), false);
		const opening = await o.run();
		expect(opening.first).toMatchObject({ status: "signedIn", me });
		expect(await opening.settled).toBeNull();
	});

	it("falls back to offline after the timeout when the server hangs", async () => {
		jest.useFakeTimers();
		let answer: (r: FetchMe) => void = () => {};
		const o = open(
			"t",
			() => new Promise<FetchMe>((resolve) => (answer = resolve)),
			false,
		);
		let result: Awaited<ReturnType<typeof openSession>> | undefined;
		o.run().then((r) => {
			result = r;
		});
		await jest.advanceTimersByTimeAsync(3900);
		expect(result).toBeUndefined();
		await jest.advanceTimersByTimeAsync(200);
		expect(result?.first).toEqual({
			status: "signedIn",
			me: null,
			offline: true,
			offlineSince: null,
		});
		// The late answer still arrives.
		answer({ ok: true, me, token: "t" });
		expect(await result?.settled).toMatchObject({ status: "signedIn", me });
	});

	it("ends the session when a slow server finally says 401", async () => {
		jest.useFakeTimers();
		let answer: (r: FetchMe) => void = () => {};
		const o = open(
			"t",
			() => new Promise<FetchMe>((resolve) => (answer = resolve)),
			false,
		);
		let result: Awaited<ReturnType<typeof openSession>> | undefined;
		o.run().then((r) => {
			result = r;
		});
		await jest.advanceTimersByTimeAsync(4100);
		answer({ ok: false, reason: "unauthorized" });
		expect(await result?.settled).toEqual({
			status: "signedOut",
			expired: true,
		});
		expect(o.token()).toBeNull();
	});
});

describe("isSessionEnded", () => {
	it.each([
		[{ status: 401 }, true],
		[{ status: 403 }, true],
		[{ status: 500 }, false],
		[new Error("network"), false],
		[null, false],
	] as const)("%j is %s", (error, ended) => {
		expect(isSessionEnded(error)).toBe(ended);
	});
});

describe("authFailureOf", () => {
	it.each([
		[{ status: 401, code: "INVALID_EMAIL_OR_PASSWORD" }, "invalidCredentials"],
		[{ status: 400, code: "INVALID_CODE" }, "invalidCode"],
		[{ status: 429 }, "rateLimited"],
		[{ status: 403, code: "EMAIL_NOT_VERIFIED" }, "emailNotVerified"],
		[{ status: 500 }, "unknown"],
	] as const)("%j is %s", (error, reason) => {
		expect(authFailureOf(error)).toBe(reason);
	});
});
