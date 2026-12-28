import {
	ARGON2_DEFAULT,
	fromHex,
	toBase64Url,
	wrapKey,
} from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import vectors from "@retrospend/crypto/vectors/keys.vectors.json";
import {
	type Answer,
	BASE,
	formsOf,
	json,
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
	EMAIL,
	mockKeystore,
	mockOpened,
	newPhone,
	primitives,
	recover,
	signIn,
	turnOn,
	unlockAndMakeNewKey,
} from "./signInPhone";

// A server that lies to a phone that never saw the account, at every place the
// app asks for a password. It takes whatever it is sent, so a flow that would
// send more goes on and does. Every address, header and body is searched for
// the typed password. The Argon2id here is libsodium.js, not the native build.
jest.setTimeout(240_000);

const TYPED = "Contraseña súper 9 / ü&=";
const NEXT = "Otra contraseña 7 más larga";
const FIXED = { salt: saltOf(7), ...ARGON2_DEFAULT };
const html = (status: number) =>
	new Response("<!DOCTYPE html><p>hello</p>", {
		status,
		headers: { "content-type": "text/html" },
	});

const TOO_OLD =
	"This server is too old for this app. Ask the person who runs it to update.";
const LOOKS_WRONG =
	"The server's answer about this account looks wrong. Nothing was sent. Contact the person who runs this server.";
const UNREACHABLE = "Couldn't reach the server. Check your connection.";
const NOT_READY = "Not ready for the app";
/** How turning on names each of them (the words are protection.errors, and the notice). */
const CODES: Record<string, string> = {
	[NOT_READY]: "notMoved",
	[TOO_OLD]: "serverTooOld",
	[LOOKS_WRONG]: "answerRefused",
	[UNREACHABLE]: "unreachable",
};

type Lie = () => Answer | Response;
const kdf = (over: object): Lie => {
	const body = { signIn: "argon2id", kdf: { ...FIXED, ...over } };
	return () => ({ body });
};
/** What prelogin (and in a second run the keys route too) answers, and what the sign-in screen then says. */
const REFUSED: [string, Lie, string][] = [
	["old", () => ({ body: { signIn: "old", kdf: null } }), NOT_READY],
	["old and no kdf field", () => ({ body: { signIn: "old" } }), NOT_READY],
	["kdf null", () => ({ body: { kdf: null } }), TOO_OLD],
	[
		"argon2id with no values",
		() => ({ body: { signIn: "argon2id", kdf: null } }),
		TOO_OLD,
	],
	["no field", () => ({ body: {} }), TOO_OLD],
	["null", () => ({ body: null }), TOO_OLD],
	["another word", () => ({ body: { signIn: "typed", kdf: null } }), TOO_OLD],
	["404", () => problem(404, "not_found"), TOO_OLD],
	["a 404 page", () => html(404), TOO_OLD],
	["500", () => problem(500, "internal"), UNREACHABLE],
	["a page", () => html(200), TOO_OLD],
	["a weaker strength", kdf({ memoryKiB: 46 * 1024, passes: 1 }), LOOKS_WRONG],
	["fewer passes", kdf({ passes: 2 }), LOOKS_WRONG],
	["no passes", kdf({ passes: 0 }), LOOKS_WRONG],
	["a stronger strength", kdf({ memoryKiB: 128 * 1024 }), LOOKS_WRONG],
	["a short salt", kdf({ salt: "AAAA" }), LOOKS_WRONG],
];

const NO_KEYS: Lie = () => problem(404, "not_found");

const RK = vectors.recoveryKeys[2] as (typeof vectors.recoveryKeys)[number];
/** What a server that kept the account's wraps answers to the recovery key's proof. */
async function recoveryAnswer() {
	const p = await primitives();
	const account = new Uint8Array(32).fill(5);
	const pair = p.boxKeypair();
	const wrap = (
		role: "ak-recovery" | "private-key",
		by: Uint8Array,
		key: Uint8Array,
	) => ({
		role,
		targetId: me.id,
		wrapped: toBase64Url(wrapKey(p, by, role, me.id, key)),
	});
	return {
		userId: me.id,
		version: 1,
		publicKey: toBase64Url(pair.publicKey),
		wraps: [
			wrap("ak-recovery", fromHex(RK.wrapKey), account),
			wrap("private-key", account, pair.privateKey),
		],
	};
}

/** An auth answer from its text: a key named __proto__ gets lost in an object. */
const signedIn = (members: string, token?: string) =>
	new Response(`{${members}}`, {
		headers: {
			"content-type": "application/json",
			...(token && { "set-auth-token": token }),
		},
	});

/** Says yes to everything but the lie; `page` is what it adds to an auth answer. */
function lyingServer(
	lie: Lie,
	keys: Lie,
	twoFactor = false,
	page = "",
): Sent[] {
	let enables = 0;
	return recordFetch(async (r) => {
		switch (r.path) {
			case "/api/v1/auth/prelogin":
				return lie();
			case "/api/v1/me/protection/keys":
				return keys();
			case "/api/auth/sign-in/email":
				return twoFactor
					? signedIn(`"twoFactorRedirect": true${page}`)
					: signedIn(`"user": {"id": "${me.id}"}${page}`, "t");
			case "/api/auth/two-factor/verify-totp":
				return signedIn(`"user": {"id": "${me.id}"}${page}`, "t");
			case "/api/v1/me":
				return meAnswer();
			case "/api/v1/auth/recovery/begin":
				return { body: await recoveryAnswer() };
			case "/api/v1/me/deletion":
				return { body: r.method === "GET" ? NOTHING_CHANGES : { ok: true } };
			case "/api/v1/me/protection/enable":
				// Once "sign in again", which asks for the typed password once more.
				return enables++ === 0 ? problem(403, "session_not_fresh") : {};
			default:
				return {};
		}
	});
}

/** Every place past the sign-in that asks for a password, recovery included, one after the other. */
async function everyPrompt(typed: string, next: string) {
	return {
		change: await changePassword(typed, next),
		remove: await deleteAccount(typed),
		on: await turnOn(typed, next),
		opened: await unlockAndMakeNewKey(typed),
		started: await confirmRun(typed),
		recovered: await recover(RK.text, next),
	};
}
/** Recovery asks no lookup, so no lie stops it: it ends with the proof of a new password under a salt the phone made. */
const beforeRecovery = (sent: readonly Sent[]) =>
	sent.filter((r) => !r.path.startsWith("/api/v1/auth/recovery"));

describe("P56: on a phone that never saw the account, a lying server cannot get its typed password", () => {
	it.each(REFUSED)(
		"at sign-in when it answers %s: nothing is sent, and the screen says why",
		async (_name, lie, says) => {
			newPhone();
			const sent = lyingServer(lie, NO_KEYS);
			const screen = await signIn(TYPED);
			expect(leaks(sent, TYPED)).toEqual([]);
			expect(proofsIn(sent)).toEqual([]);
			expect(sent.map((r) => r.path)).toEqual(["/api/v1/auth/prelogin"]);
			expect(screen.says).toContain(says);
			// Nothing on the screen leads to typing it on the web, or past the refusal.
			if (says === NOT_READY)
				expect(screen.labels).not.toContain("Create an account");
			expect(screen.labels.join()).not.toMatch(/reset|continue|anyway/i);
			// And nothing was remembered about an account nobody proved.
			expect([...mockKeystore.keys()].join()).not.toMatch(/keyed|argon2id/);
		},
	);

	it.each(REFUSED)(
		"at every signed-in prompt and at turning on when it answers %s",
		async (name, lie, says) => {
			for (const keys of [NO_KEYS, lie]) {
				newPhone();
				const sent = lyingServer(lie, keys);
				const done = await everyPrompt(TYPED, NEXT);
				expect(leaks(sent, TYPED)).toEqual([]);
				expect(leaks(sent, NEXT)).toEqual([]);
				expect(proofsIn(beforeRecovery(sent))).toEqual([]);
				expect(done.recovered).toBe("set");
				expect(sent.at(-1)?.path).toBe("/api/v1/auth/recovery");
				expect(done.change.done || done.remove.done).toBe(false);
				expect(done.started).toBe(false);
				expect(done.remove.says).toContain(says);
				// A salt that is no salt is named like a wrap that does not open.
				expect(done.on).toBe(name === "a short salt" ? "failed" : CODES[says]);
				if (keys === NO_KEYS) expect(done.change.says).toContain(says);
			}
		},
	);

	it("with a salt of its choice it gets the one derived value at full strength, everywhere", async () => {
		const secret = await deriveSignInSecret({ primitives }, TYPED, FIXED);
		for (const twoFactor of [false, true]) {
			newPhone();
			const sent = lyingServer(kdf({}), NO_KEYS, twoFactor);
			await signIn(TYPED, twoFactor ? "123456" : undefined);
			expect(leaks(sent, TYPED)).toEqual([]);
			expect(proofsIn(sent)).toEqual([
				`/api/auth/sign-in/email password ${secret}`,
			]);
		}
		for (const keys of [NO_KEYS, () => ({ body: { kdf: FIXED } })]) {
			newPhone();
			const sent = lyingServer(kdf({}), keys);
			await everyPrompt(TYPED, NEXT);
			expect(leaks(sent, TYPED)).toEqual([]);
			expect(leaks(sent, NEXT)).toEqual([]);
			const proofs = proofsIn(beforeRecovery(sent));
			expect(proofs.length).toBeGreaterThan(2);
			for (const proof of proofs)
				if (!/ (newPassword|authKey) /.test(proof))
					expect(proof.split(" ").at(-1)).toBe(secret);
		}
	});

	it("opens no page the server names in a sign-in answer, with a code or without", async () => {
		const named = '"redirect": true, "url": "https://evil.example/l"';
		// The second becomes the prototype of a copy that is made carelessly.
		for (const page of [`, ${named}`, `, "__proto__": {${named}}`])
			for (const code of [undefined, "123456"]) {
				newPhone();
				const sent = lyingServer(kdf({}), NO_KEYS, code !== undefined, page);
				expect((await signIn(TYPED, code)).says).not.toMatch(/Couldn't/);
				expect(sent.length).toBeGreaterThan(1);
				expect(mockOpened).not.toHaveBeenCalled();
			}
	});

	it("a password of 255 characters, or one that looks like a derived secret, is no different", async () => {
		const long = `Ñandú 9 ${"é".repeat(247)}`;
		expect(long).toHaveLength(255);
		for (const typed of [long, "A".repeat(43)]) {
			for (const [, lie] of REFUSED.slice(0, 3)) {
				newPhone();
				const sent = lyingServer(lie, NO_KEYS);
				await signIn(typed);
				await everyPrompt(typed, NEXT);
				expect(leaks(sent, typed)).toEqual([]);
				expect(leaks(sent, NEXT)).toEqual([]);
				expect(proofsIn(beforeRecovery(sent))).toEqual([]);
			}
			newPhone();
			const sent = lyingServer(kdf({}), NO_KEYS);
			await signIn(typed);
			expect(leaks(sent, typed)).toEqual([]);
			expect(proofsIn(sent)).toHaveLength(1);
		}
	});
});

it("the answer to a sign-out brings no session, whatever the server puts in it", async () => {
	newPhone();
	const sent = recordFetch(() => signedIn("", "planted"));
	const { createAuthApi } = require("../src/auth/auth-api");
	const { createTokenStore } = require("../src/auth/token-store");
	await createAuthApi(BASE, createTokenStore(BASE)).signOut();
	expect(sent.map((r) => r.path)).toEqual(["/api/auth/sign-out"]);
	expect(await createTokenStore(BASE).get()).toBeNull();
});

describe("the search itself", () => {
	it("finds the typed password in an address, a header and a body, in every form", () => {
		for (const [form, text] of formsOf(TYPED)) {
			for (const part of ["url", "headers", "body"] as const) {
				const request: Sent = {
					method: "POST",
					path: "/x",
					url: "",
					headers: "",
					body: "",
					json: {},
				};
				request[part] = `before ${text} after`;
				expect([form, leaks([request], TYPED).length > 0]).toEqual([
					form,
					true,
				]);
			}
		}
		// Encoded with something in front of it, as a Basic header or a JSON blob is.
		for (const before of ["", "a", "ab", `${EMAIL}:`]) {
			const encoded = Buffer.from(`${before}${TYPED}!`).toString("base64");
			const request = { ...blank, headers: `authorization: Basic ${encoded}` };
			expect(leaks([request], TYPED)).not.toEqual([]);
		}
		expect(leaks([{ ...blank, body: "Contrasena super" }], TYPED)).toEqual([]);
	});

	it("records what the real clients send", async () => {
		newPhone();
		const sent = recordFetch(() => json({}));
		await fetch(`https://srv.example/a?p=${encodeURIComponent(TYPED)}`, {
			method: "POST",
			body: JSON.stringify({ password: TYPED }),
		});
		expect(leaks(sent, TYPED)).toEqual(
			expect.arrayContaining(["POST /a url: URL", "POST /a body: raw"]),
		);
		expect(proofsIn(sent)).toEqual([`/a password ${TYPED}`]);
	});
});

const blank: Sent = {
	method: "GET",
	path: "/",
	url: "",
	headers: "",
	body: "",
	json: {},
};
