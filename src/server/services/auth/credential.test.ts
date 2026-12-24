/**
 * The stored sign-in forms without a database: what each row accepts, what is
 * unreadable, and how much work every answer costs. The routes on Postgres are
 * credential.pg.test.ts.
 */
import { createHash } from "node:crypto";
import {
	credentialText,
	fromBase64Url,
	signInSecret,
	toBase64Url,
} from "@retrospend/crypto";
import { deriveSignInSecret } from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import * as scrypt from "better-auth/crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkNewPassword,
	formOf,
	hash,
	kdfOf,
	keyedCredential,
	newCredential,
	oldCredential,
	refuseTypedText,
	serverMadeCredential,
	TypedPasswordError,
	UNUSABLE,
	verify,
} from "./credential";

// Every derivation is a full Argon2id run (64 MiB, 3 passes), slow on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

// Real implementations, counted.
vi.mock("better-auth/crypto", async (original) => {
	const actual = await original<typeof import("better-auth/crypto")>();
	return {
		...actual,
		hashPassword: vi.fn(actual.hashPassword),
		verifyPassword: vi.fn(actual.verifyPassword),
	};
});
vi.mock("node:crypto", async (original) => {
	const actual = await original<typeof import("node:crypto")>();
	return { ...actual, createHash: vi.fn(actual.createHash) };
});
const typed = vi.hoisted(() => ({ accepted: true }));
vi.mock("./typed-new-password", () => ({
	acceptsTypedNewPassword: () => typed.accepted,
}));

const PASSWORD = "Correct horse 1";
const SALT = "AAECAwQFBgcICQoLDA0ODw";
const SECRET = signInSecret(Uint8Array.from({ length: 32 }, (_, i) => i));
const OTHER = signInSecret(new Uint8Array(32).fill(7));
const TEXT = credentialText({
	kdf: { salt: SALT, memoryKiB: 65536, passes: 3 },
	secret: SECRET,
});
// SHA-256 of the bytes 00 to 1f, from `sha256sum`.
const SECRET_HASH =
	"630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd";

beforeEach(() => {
	typed.accepted = true;
});

describe("the stored forms", () => {
	it("stores a credential text as its salt, strength and the hash of the secret", async () => {
		const row = await newCredential(TEXT, "signUp");
		expect(row).toBe(`rs2:argon2id:65536:3:${SALT}:${SECRET_HASH}`);
		expect(await hash(TEXT)).toBe(row);
		expect(formOf(row)).toBe("argon2id");
		expect(kdfOf(row)).toEqual({ salt: SALT, memoryKiB: 65536, passes: 3 });
	});

	it("stores a keyed account's secret as its hash alone", () => {
		const row = keyedCredential(SECRET);
		expect(row).toBe(`rs2:keys:${SECRET_HASH}`);
		expect(formOf(row)).toBe("keys");
		expect(kdfOf(row)).toBeNull();
		expect(() => keyedCredential(PASSWORD)).toThrow();
	});

	it("a server-made password signs in the way a device derives it", async () => {
		const row = await serverMadeCredential(PASSWORD);
		const kdf = kdfOf(row);
		if (!kdf) throw new Error("no kdf");
		const secret = await deriveSignInSecret(
			{ primitives: createWebPrimitives },
			PASSWORD,
			kdf,
		);
		expect(await verify({ hash: row, password: secret })).toBe(true);
		expect(await serverMadeCredential(PASSWORD)).not.toBe(row);
	});
});

describe("verify", () => {
	it("a new row takes its secret and nothing else", async () => {
		for (const row of [
			await newCredential(TEXT, "signUp"),
			keyedCredential(SECRET),
		]) {
			expect(await verify({ hash: row, password: SECRET })).toBe(true);
			for (const password of [
				OTHER,
				PASSWORD,
				TEXT,
				row,
				SECRET_HASH,
				// The stored hash dressed up as a secret.
				toBase64Url(Buffer.from(SECRET_HASH, "hex")),
				"",
			])
				expect(await verify({ hash: row, password }), password).toBe(false);
		}
	});

	it("an old row runs everything through scrypt: its own stored value is no password", async () => {
		const row = await oldCredential(PASSWORD);
		const [salt = "", key = ""] = row.split(":");
		expect(await verify({ hash: row, password: PASSWORD })).toBe(true);
		for (const password of [row, salt, key, SECRET, "correct horse 1"])
			expect(await verify({ hash: row, password })).toBe(false);
		// A 43-character password that reads as a secret still works there.
		const lookalike = await oldCredential(SECRET);
		expect(await verify({ hash: lookalike, password: SECRET })).toBe(true);
	});

	it("refuses every row it cannot read, whatever is sent", async () => {
		const row = `rs2:argon2id:65536:3:${SALT}:${SECRET_HASH}`;
		for (const stored of [
			UNUSABLE,
			"",
			SECRET,
			SECRET_HASH,
			`${row}:`,
			`${row}\n`,
			row.toUpperCase(),
			row.replace("argon2id", "argon2i"),
			row.replace("rs2", "rs3"),
			`rs2:keys:${SECRET_HASH.slice(1)}`,
			`rs2:keys:${SECRET}`,
		]) {
			expect(formOf(stored), stored).toBe("unusable");
			for (const password of [SECRET, PASSWORD, stored])
				expect(await verify({ hash: stored, password }), stored).toBe(false);
		}
	});
});

describe("what may become a new password", () => {
	it("refuses a bare secret and a broken credential text on every path", async () => {
		for (const text of [SECRET, TEXT.slice(0, -1), "rsc1:Correct horse 1"]) {
			for (const path of ["signUp", "reset", "change"] as const) {
				expect(() => checkNewPassword(text, path)).toThrow(
					"Choose another password",
				);
				await expect(newCredential(text, path)).rejects.toThrow();
			}
			// better-auth's hash cannot throw, so it stores what signs nobody in.
			expect(await hash(text)).toBe(UNUSABLE);
		}
	});

	it("takes typed text in the old form while the path is open, and not after", async () => {
		expect(formOf(await newCredential(PASSWORD, "change"))).toBe("old");
		typed.accepted = false;
		await expect(newCredential(PASSWORD, "change")).rejects.toBeInstanceOf(
			TypedPasswordError,
		);
		expect(formOf(await newCredential(TEXT, "change"))).toBe("argon2id");
	});

	it("takes typed text at a password change only, never at sign-up or a reset", async () => {
		const { acceptsTypedNewPassword } = await vi.importActual<
			typeof import("./typed-new-password")
		>("./typed-new-password");
		expect(
			(["signUp", "reset", "change"] as const).filter(acceptsTypedNewPassword),
		).toEqual(["change"]);
		// better-auth's sign-up stores what this answers.
		expect(await hash(PASSWORD)).toBe(UNUSABLE);
	});

	it("names typed text on a new row, and nothing else", async () => {
		const old = await oldCredential(PASSWORD);
		expect(() => refuseTypedText(old, PASSWORD)).not.toThrow();
		for (const row of [
			await newCredential(TEXT, "change"),
			keyedCredential(SECRET),
			UNUSABLE,
		]) {
			expect(() => refuseTypedText(row, PASSWORD)).toThrow(TypedPasswordError);
			// A wrong secret is a wrong password, for `verify` to say.
			expect(() => refuseTypedText(row, OTHER)).not.toThrow();
		}
	});
});

describe("equal work", () => {
	/** How many slow and quick hashes `run` costs. */
	async function work(run: () => Promise<unknown>) {
		vi.mocked(scrypt.hashPassword).mockClear();
		vi.mocked(scrypt.verifyPassword).mockClear();
		vi.mocked(createHash).mockClear();
		await run();
		return {
			scrypt:
				vi.mocked(scrypt.hashPassword).mock.calls.length +
				vi.mocked(scrypt.verifyPassword).mock.calls.length,
			sha: vi.mocked(createHash).mock.calls.length,
		};
	}

	it("costs an address with no account the same as a new, keyed or unusable row, for any text", async () => {
		const rows = [
			await newCredential(TEXT, "signUp"),
			keyedCredential(SECRET),
			UNUSABLE,
		];
		for (const [text, cost] of [
			[SECRET, { scrypt: 0, sha: 1 }],
			[OTHER, { scrypt: 0, sha: 1 }],
			[TEXT, { scrypt: 0, sha: 1 }],
			[PASSWORD, { scrypt: 1, sha: 0 }],
			[TEXT.slice(0, -1), { scrypt: 1, sha: 0 }],
		] as const) {
			// better-auth calls `hash` when it finds no account.
			expect(await work(() => hash(text)), text).toEqual(cost);
			for (const row of rows)
				expect(
					await work(() => verify({ hash: row, password: text })),
					`${formOf(row)} ${text}`,
				).toEqual(cost);
		}
	});

	it("costs typed text on an old row one scrypt too", async () => {
		const row = await oldCredential(PASSWORD);
		expect(await work(() => verify({ hash: row, password: PASSWORD }))).toEqual(
			{ scrypt: 1, sha: 0 },
		);
	});
});
