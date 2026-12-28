import {
	fromBase64Url,
	type Primitives,
	recoveryWrapDigest,
	toBase64Url,
} from "@retrospend/crypto";
import {
	HonestServer,
	leaks,
	me,
	meAnswer,
	NOTHING_CHANGES,
	problem,
	proofsIn,
	recordFetch,
	type Sent,
	saltOf,
} from "./recordedServer";
import {
	changePassword,
	confirmRun,
	deleteAccount,
	mockKeystore,
	mockLocked,
	newPhone,
	openApp,
	primitives,
	signIn,
	turnOff,
	turnOn,
	unlockAndMakeNewKey,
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
	return { seen: of("argon2id"), keys: of("keyset") };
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

	it("P02: a phone that has seen an account protected sends no typed password, at any prompt, to a server that calls it old and unprotected", async () => {
		newPhone();
		await moved(TYPED);
		await signIn(TYPED);
		await turnOn(TYPED, KEYED);
		me.protection = "ON";
		await signIn(KEYED);
		me.protection = "OFF";
		serve({ form: "old", typed: KEYED });
		for (const { says } of [await signIn(KEYED), await deleteAccount(KEYED)])
			expect(says).toContain(LOOKS_WRONG);
		expect((await changePassword(KEYED, "Otra frase protegida 8")).done).toBe(
			false,
		);
		expect(await turnOn(KEYED, "Otra frase protegida 8")).toBe("answerRefused");
		await unlockAndMakeNewKey(KEYED);
		await confirmRun(KEYED);
		expect(proofsIn(sent)).toEqual([]);
		expect(leaks(sent, KEYED)).toEqual([]);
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
		expect([...mockKeystore.keys()].join()).not.toContain("_keyed_");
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
	async function resetElsewhere() {
		const server = await moved(TYPED);
		await signIn(TYPED);
		expect(await turnOn(TYPED, KEYED)).toBeNull();
		await server.resetTo("Set by a reset 5");
		return server;
	}

	it("after a reset while protection is off needs no way around: changing and turning on work again", async () => {
		newPhone();
		await resetElsewhere();
		expect((await signIn("Set by a reset 5")).says).not.toMatch(FAILED);
		expect((await changePassword("Set by a reset 5", PLAIN)).done).toBe(true);
		expect(paths()).toContain("/api/v1/me/password");
		expect(remembered().keys).toBeNull();
		expect(await turnOn(PLAIN, "Una frase protegida 8 ñ")).toBeNull();
	});

	it("while protection is on, a server that lost the keys is not believed, until the person turns it off here", async () => {
		newPhone();
		await resetElsewhere();
		me.protection = "ON";
		expect((await signIn("Set by a reset 5")).says).not.toMatch(FAILED);
		// It says OFF now, answers 404 for the keys and would take a plain change.
		me.protection = "OFF";
		for (let round = 0; round < 2; round++) {
			sent.length = 0;
			const change = await changePassword("Set by a reset 5", KEYED);
			expect(change.says).toContain("no protection keys now");
			expect(await turnOn("Set by a reset 5", KEYED)).toBe("answerRefused");
			expect(proofsIn(sent)).toEqual([]);
			// Another sign-in changes nothing about it.
			await signIn("Set by a reset 5");
		}
		await turnOff();
		expect(await turnOn("Set by a reset 5", KEYED)).toBeNull();
	});

	it("while the phone cannot read whether protection is on, nothing is changed or turned on", async () => {
		newPhone();
		mockLocked.prefix = "retrospend_protection";
		await moved(TYPED);
		await signIn(TYPED);
		sent.length = 0;
		expect((await changePassword(TYPED, KEYED)).done).toBe(false);
		expect(await turnOn(TYPED, KEYED)).not.toBeNull();
		expect(proofsIn(sent)).toEqual([]);
	});

	it("with a salt the liar chose, the account still counts as one with keys", async () => {
		newPhone();
		const server = await moved(TYPED);
		await signIn(TYPED);
		await turnOn(TYPED, KEYED);
		me.protection = "ON";
		await signIn(KEYED);
		sent = recordFetch((r) => {
			if (r.path === "/api/v1/auth/prelogin")
				return {
					body: {
						signIn: "argon2id",
						kdf: { salt: saltOf(9), memoryKiB: 65536, passes: 3 },
					},
				};
			if (r.path === "/api/v1/me") return meAnswer();
			if (r.path === "/api/auth/sign-in/email")
				return { body: { user: { id: me.id } }, token: "t" };
			if (r.path === "/api/v1/me/protection/keys")
				return problem(404, "not_found");
			return { body: { signedOut: 0 } };
		});
		me.protection = "OFF";
		await signIn(KEYED);
		sent.length = 0;
		expect((await changePassword(KEYED, "Otra frase protegida 8")).done).toBe(
			false,
		);
		expect(proofsIn(sent)).toEqual([]);
		expect(server.row.form).toBe("keys");
	});
});

describe("an email changed somewhere else while the app runs", () => {
	const NEW_EMAIL = "ana.new@example.com";

	it("the right password still changes the password, turns protection on and deletes the account", async () => {
		newPhone();
		const server = await moved(TYPED);
		await signIn(TYPED);
		me.email = NEW_EMAIL;
		expect((await changePassword(TYPED, PLAIN)).done).toBe(true);
		// Also when it has to sign in again on the way, which takes the new address.
		server.staleSession = true;
		expect(await turnOn(PLAIN, KEYED)).toBeNull();
		expect((await changePassword(KEYED, "Otra frase protegida 8")).done).toBe(
			true,
		);
		expect((await deleteAccount("Otra frase protegida 8")).done).toBe(true);
		expect(server.deleted).toBe(true);
	});

	it("sends nothing when the server cannot say who is signed in, or says it is someone else", async () => {
		newPhone();
		const { handle } = await moved(TYPED);
		await signIn(TYPED);
		const them = { ...me, id: "0b1f2e3d-4c5b-4a69-8877-999999999999" };
		for (const [answer, says] of [
			[problem(500, "internal"), "Couldn't reach the server."],
			[{ body: them }, LOOKS_WRONG],
			[{ body: {} }, LOOKS_WRONG],
		] as const) {
			sent = recordFetch((r) => (r.path === "/api/v1/me" ? answer : handle(r)));
			expect((await changePassword(TYPED, PLAIN)).says).toContain(says);
			expect((await deleteAccount(TYPED)).says).toContain(says);
			expect(await turnOn(TYPED, KEYED)).not.toBeNull();
			expect(proofsIn(sent)).toEqual([]);
			expect(paths()).not.toContain("/api/v1/auth/prelogin");
		}
	});

	/** From now on the server names another address, has no keys and takes everything. */
	function lieAbout(prelogin: object) {
		me.email = "someone.else@example.com";
		sent = recordFetch((r) => {
			if (r.path === "/api/v1/me") return meAnswer();
			if (r.path === "/api/v1/auth/prelogin") return { body: prelogin };
			if (r.path === "/api/v1/me/protection/keys")
				return problem(404, "not_found");
			if (r.path === "/api/v1/me/deletion" && r.method === "GET")
				return { body: NOTHING_CHANGES };
			return { body: { signedOut: 0 } };
		});
	}
	const DERIVE = {
		signIn: "argon2id",
		kdf: { salt: saltOf(9), memoryKiB: 65536, passes: 3 },
	};

	it.each(["ON", "OFF"] as const)(
		"another address in GET /me does not make the phone forget the keys of an account, protection %s",
		async (state) => {
			newPhone();
			await moved(TYPED);
			await signIn(TYPED);
			expect(await turnOn(TYPED, KEYED)).toBeNull();
			me.protection = state;
			await signIn(KEYED);
			me.protection = "OFF";
			lieAbout(DERIVE);
			const change = await changePassword(KEYED, "Otra frase protegida 8");
			expect(change.done).toBe(false);
			expect(change.says).toContain("no protection keys now");
			expect(await turnOn(KEYED, "Otra frase protegida 8")).toBe(
				"answerRefused",
			);
			expect(proofsIn(sent)).toEqual([]);
		},
	);

	it("an account that is protected counts as one with keys on a phone that has no record of them", async () => {
		newPhone();
		await moved(TYPED);
		me.protection = "ON";
		await signIn(TYPED);
		expect(remembered().keys).toBeNull();
		me.protection = "OFF";
		sent.length = 0;
		expect((await changePassword(TYPED, KEYED)).says).toContain(
			"no protection keys now",
		);
		expect(await turnOn(TYPED, KEYED)).toBe("answerRefused");
		expect(proofsIn(sent)).toEqual([]);
	});

	it("nor does it bring back the notice for an account this phone signed in to with a secret", async () => {
		newPhone();
		await moved(TYPED);
		await signIn(TYPED);
		lieAbout({ signIn: "old", kdf: null });
		for (const { says, done } of [
			await changePassword(TYPED, PLAIN),
			await deleteAccount(TYPED),
		]) {
			expect(done).toBe(false);
			expect(says).toContain(LOOKS_WRONG);
			expect(says).not.toContain(NOT_READY);
		}
		expect(await turnOn(TYPED, KEYED)).toBe("answerRefused");
		expect(proofsIn(sent)).toEqual([]);
	});
});

describe("turning on with a session that is too old", () => {
	it("derives the current password once for the proof and the new sign-in", async () => {
		newPhone();
		const server = await moved(TYPED);
		const salt = server.row.form === "argon2id" ? server.row.kdf.salt : "";
		await signIn(TYPED);
		server.staleSession = true;
		const argon2id = jest.spyOn(p, "argon2id");
		expect(await turnOn(TYPED, KEYED)).toBeNull();
		const current = argon2id.mock.calls.filter(
			([, bytes]) => toBase64Url(bytes) === salt,
		);
		argon2id.mockRestore();
		expect(current).toHaveLength(1);
		expect(paths().filter((x) => x === "/api/auth/sign-in/email")).toHaveLength(
			2,
		);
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
