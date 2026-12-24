import {
	fromBase64Url,
	type Primitives,
	recoveryWrapDigest,
	toBase64Url,
} from "@retrospend/crypto";
import {
	HonestServer,
	leaks,
	problem,
	proofsIn,
	recordFetch,
	type Sent,
	saltOf,
} from "./recordedServer";
import {
	changePassword,
	deleteAccount,
	mockKeystore,
	mockLocked,
	newPhone,
	openApp,
	server as phoneHears,
	primitives,
	signIn,
	turnOff,
	turnOn,
} from "./signInPhone";

// A phone and one account on an honest server, from an old account to a moved
// one to one with protection keys: what works, what the phone remembers, and
// that no typed password is in any request on the way. The Argon2id here is
// libsodium.js, not the native build.
jest.setTimeout(240_000);

const TYPED = "Contraseña súper 9 / ü&=";
const PLAIN = "A new password 77";
const KEYED = "Una frase protegida 7 ñ";
const LOOKS_WRONG =
	"The server's answer about this account looks wrong. Nothing was sent. Contact the person who runs this server.";
const NOT_READY = "Not ready for the app";
const FAILED = /don't match|Not ready|looks wrong|Couldn't|too old/;

let p: Primitives;
beforeAll(async () => {
	p = await primitives();
});

let sent: Sent[];
function serve(row: HonestServer["row"], code?: string): HonestServer {
	const server = new HonestServer(row, p, {
		code,
		digest: (wrap) =>
			toBase64Url(recoveryWrapDigest(p, fromBase64Url(wrap) as Uint8Array)),
	});
	sent = recordFetch(server.handle);
	return server;
}
/** An account whose password was `typed` and that has signed in on the web since. */
async function moved(typed: string, code?: string) {
	const server = serve({ form: "old", typed }, code);
	await server.moveOnTheWeb();
	return server;
}
/** What the phone remembers about the account, by record. */
const remembered = () => {
	const of = (name: string) =>
		[...mockKeystore].find(([k]) => k.startsWith(`retrospend_${name}_`))?.[1] ??
		null;
	return { seen: of("argon2id"), keys: of("keyed") };
};
const NOTHING = { seen: null, keys: null };
const saltOfSet = (server: HonestServer) =>
	server.row.form === "keys" ? server.row.kdf.salt : "no key set";
const paths = () => sent.map((r) => r.path);

const PASSWORDS: [string, string][] = [
	["accents and signs", TYPED],
	["spaces around it", "  Dos espacios 2  "],
	["255 characters", `Ñandú 9 ${"é".repeat(247)}`],
	["another script and an emoji", "Пароль Aa1 😀 咸辣"],
];

describe("an old account, then the same one moved", () => {
	it.each(PASSWORDS)(
		"with %s: not ready, one sign-in on the web, then in",
		async (_name, typed) => {
			newPhone();
			const server = serve({ form: "old", typed });
			expect((await signIn(typed)).says).toContain(NOT_READY);
			for (const prompt of [
				await changePassword(typed, PLAIN),
				await deleteAccount(typed),
			]) {
				expect(prompt.says).toContain(NOT_READY);
				expect(prompt.done).toBe(false);
			}
			expect(await turnOn(typed, KEYED)).toBe("notMoved");
			expect(proofsIn(sent)).toEqual([]);
			expect(remembered()).toEqual(NOTHING);

			await server.moveOnTheWeb();
			expect((await signIn(typed)).says).not.toMatch(FAILED);
			expect(server.passed).toBe(1);
			expect(remembered()).toEqual({ seen: "1", keys: null });
			expect(leaks(sent, typed)).toEqual([]);
		},
	);

	it("a wrong password on a moved account is a wrong password, and nothing is remembered", async () => {
		newPhone();
		await moved(TYPED);
		expect((await signIn("Another password 1")).says).toContain(
			"That email and password don't match.",
		);
		expect(remembered()).toEqual(NOTHING);
	});

	it("once signed in, the phone refuses a server that calls the account old, everywhere, and says who to contact", async () => {
		newPhone();
		await moved(TYPED);
		await signIn(TYPED);
		openApp();
		serve({ form: "old", typed: TYPED });
		for (const { says } of [
			await signIn(TYPED),
			// The record holds in any letter case and with spaces around it.
			await signIn(TYPED, undefined, " Ana@Example.COM "),
			await changePassword(TYPED, PLAIN),
			await deleteAccount(TYPED),
		]) {
			expect(says).toContain(LOOKS_WRONG);
			expect(says).not.toContain(NOT_READY);
		}
		expect(await turnOn(TYPED, KEYED)).toBe("answerRefused");
		expect(proofsIn(sent)).toEqual([]);
		expect(leaks(sent, TYPED)).toEqual([]);
	});
});

describe("two-factor", () => {
	it("remembers the account only once the code was right", async () => {
		newPhone();
		const server = await moved(TYPED, "123456");
		expect((await signIn(TYPED, "000000")).says).toContain(
			"That code isn't right. Try again.",
		);
		expect(server.passed).toBe(1);
		expect(remembered()).toEqual(NOTHING);
		expect((await signIn(TYPED, "123456")).says).not.toMatch(FAILED);
		expect(remembered()).toEqual({ seen: "1", keys: null });
		expect(leaks(sent, TYPED)).toEqual([]);
	});
});

describe("a moved account without keys", () => {
	it.each(PASSWORDS)(
		"with %s changes its password the plain way: the new one signs in, the old one does not",
		async (_name, typed) => {
			const next = `${typed.slice(0, 200)} 8Zz`;
			newPhone();
			const server = await moved(typed);
			await signIn(typed);
			expect((await changePassword(typed, next)).done).toBe(true);
			expect(paths()).toContain("/api/v1/me/password");
			expect(server.row.form).toBe("argon2id");
			expect((await signIn(typed)).says).toContain("don't match");
			expect((await signIn(next)).says).not.toMatch(FAILED);
			expect(leaks(sent, typed)).toEqual([]);
			expect(leaks(sent, next)).toEqual([]);
		},
	);

	it("is deleted with its secret, and the phone forgets the address", async () => {
		newPhone();
		const server = await moved(TYPED);
		await signIn(TYPED);
		expect((await deleteAccount(TYPED)).done).toBe(true);
		expect(server.deleted).toBe(true);
		expect(remembered()).toEqual(NOTHING);
		expect(leaks(sent, TYPED)).toEqual([]);
	});

	it("says a wrong current password in both sheets", async () => {
		newPhone();
		const server = await moved(TYPED);
		await signIn(TYPED);
		expect((await changePassword("Not it 11", PLAIN)).says).toContain(
			"The current password is wrong.",
		);
		expect((await deleteAccount("Not it 11")).says).toContain(
			"Check your password",
		);
		expect(server.deleted).toBe(false);
	});
});

describe("turning on, signing out and in, and changing that password", () => {
	it.each([
		["", undefined],
		[" with two-factor", "123456"],
	])(
		"works%s, also when the session is too old, and keeps the salt of the key set",
		async (_name, code) => {
			const last = "Otra frase protegida 8 ü";
			newPhone();
			const server = await moved(TYPED, code);
			await signIn(TYPED, code);
			sent.length = 0;
			server.staleSession = true;
			expect(await turnOn(TYPED, KEYED, code ?? null)).toBeNull();
			// It signed in again on the way, with the secret.
			expect(paths()).toContain("/api/auth/sign-in/email");
			const salt = saltOfSet(server);
			expect(remembered()).toEqual({ seen: "1", keys: salt });

			openApp();
			expect((await signIn(KEYED, code)).says).not.toMatch(FAILED);
			expect(remembered()).toEqual({ seen: "1", keys: salt });

			// 13 characters are enough for an account without keys, not for this one.
			expect((await changePassword(KEYED, "Abcdefghij123")).done).toBe(false);
			expect((await changePassword(KEYED, last)).done).toBe(true);
			expect(paths()).toContain("/api/v1/me/protection/password");
			expect(paths()).not.toContain("/api/v1/me/password");
			expect((await signIn(last, code)).says).not.toMatch(FAILED);
			expect(remembered()).toEqual({ seen: "1", keys: saltOfSet(server) });
			for (const typed of [TYPED, KEYED, last])
				expect(leaks(sent, typed)).toEqual([]);
		},
	);
});

describe("what an earlier build left on the phone", () => {
	/** Its record: "1", written for any address that got a salt. */
	async function withOldRecord() {
		newPhone();
		await signIn(TYPED);
		const seen = [...mockKeystore.keys()].find((k) => k.includes("argon2id"));
		if (!seen) throw new Error("no record");
		newPhone();
		mockKeystore.set(seen.replace("argon2id", "keyed"), "1");
	}

	it("locks nobody out of signing in, turning on or changing the password", async () => {
		await moved(TYPED);
		await withOldRecord();
		expect((await signIn(TYPED)).says).not.toMatch(FAILED);
		expect((await changePassword(TYPED, PLAIN)).done).toBe(true);
		expect(paths()).toContain("/api/v1/me/password");

		await moved(TYPED);
		await withOldRecord();
		await signIn(TYPED);
		expect(await turnOn(TYPED, KEYED)).toBeNull();
	});

	it("shows an account that has not moved the notice, not a refusal", async () => {
		await moved(TYPED);
		await withOldRecord();
		serve({ form: "old", typed: TYPED });
		expect((await signIn(TYPED)).says).toContain(NOT_READY);
		expect(proofsIn(sent)).toEqual([]);
	});
});

describe("a sign-in with another salt than the key set's", () => {
	/** Turned on here, and then the password was set somewhere else. */
	async function resetElsewhere(me: "ON" | "OFF" | null) {
		newPhone();
		const server = await moved(TYPED);
		phoneHears.me = me;
		await signIn(TYPED);
		expect(await turnOn(TYPED, KEYED)).toBeNull();
		await server.resetTo("Set by a reset 5");
		return server;
	}

	it("after a reset while protection is off needs no way around: changing and turning on work again", async () => {
		await resetElsewhere("OFF");
		expect((await signIn("Set by a reset 5")).says).not.toMatch(FAILED);
		expect((await changePassword("Set by a reset 5", PLAIN)).done).toBe(true);
		expect(paths()).toContain("/api/v1/me/password");
		expect(remembered().keys).toBeNull();
		expect(await turnOn(PLAIN, "Una frase protegida 8 ñ")).toBeNull();
	});

	it.each([
		["on", "ON"],
		["not known", null],
	] as const)(
		"while protection is %s, a server that lost the keys is not believed, until the person turns it off here",
		async (_name, me) => {
			await resetElsewhere(me);
			expect((await signIn("Set by a reset 5")).says).not.toMatch(FAILED);
			// The server answers 404 for the keys and would take a plain change.
			sent.length = 0;
			const change = await changePassword("Set by a reset 5", KEYED);
			expect(change.says).toContain("no protection keys now");
			expect(await turnOn("Set by a reset 5", KEYED)).toBe("answerRefused");
			expect(proofsIn(sent)).toEqual([]);
			// Another sign-in changes nothing about it.
			await signIn("Set by a reset 5");
			expect(await turnOn("Set by a reset 5", KEYED)).toBe("answerRefused");

			await turnOff();
			expect(await turnOn("Set by a reset 5", KEYED)).toBeNull();
		},
	);

	it("with a salt the liar chose, the account still counts as one with keys", async () => {
		newPhone();
		const server = await moved(TYPED);
		phoneHears.me = "ON";
		await signIn(TYPED);
		await turnOn(TYPED, KEYED);
		sent = recordFetch((r) => {
			if (r.path === "/api/v1/auth/prelogin")
				return {
					body: {
						signIn: "argon2id",
						kdf: { salt: saltOf(9), memoryKiB: 65536, passes: 3 },
					},
				};
			if (r.path === "/api/auth/sign-in/email")
				return { body: { user: {} }, token: "t" };
			if (r.path === "/api/v1/me/protection/keys")
				return problem(404, "not_found");
			return { body: { signedOut: 0 } };
		});
		phoneHears.me = "OFF";
		await signIn(KEYED);
		sent.length = 0;
		expect((await changePassword(KEYED, "Otra frase protegida 8")).done).toBe(
			false,
		);
		expect(proofsIn(sent)).toEqual([]);
		expect(server.row.form).toBe("keys");
	});
});

describe("a keystore that does not answer", () => {
	it("cannot be read: nothing is asked or sent", async () => {
		newPhone();
		await moved(TYPED);
		mockLocked.prefix = "retrospend_argon2id";
		expect((await signIn(TYPED)).says).toContain(
			"Couldn't sign in. Try again.",
		);
		expect(sent).toEqual([]);
	});

	it("cannot take the record: the sign-in does not stand, with a code or without", async () => {
		for (const code of [undefined, "123456"]) {
			newPhone();
			const { handle } = await moved(TYPED, code);
			sent = recordFetch((r) => {
				// It fails between the last step and the record of it.
				if (/verify-totp/.test(r.path) || (!code && /sign-in/.test(r.path)))
					mockLocked.prefix = "retrospend_argon2id";
				return handle(r);
			});
			expect((await signIn(TYPED, code)).says).toContain(
				"Couldn't sign in. Try again.",
			);
			expect(paths()).toContain("/api/auth/sign-out");
			expect(
				[...mockKeystore.keys()].filter((k) => k.includes("bearer")),
			).toEqual([]);
		}
	});
});
