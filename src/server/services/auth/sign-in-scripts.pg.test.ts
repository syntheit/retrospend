/**
 * The two owner scripts of the sign-in change, run as an owner runs them, each
 * in its own process: a one-time password for one account, and the one-time
 * sign-out of every browser.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { rowToken, sessionFor } from "~/server/api/v1/core/__tests__/harness";
import {
	accepts,
	authPost,
	freshIp,
	madeCredential,
	signsIn,
} from "~/test/credentials";
import { approvedDeviceCode, deviceCodeRows } from "~/test/device-codes";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { stayInWindow } from "~/test/rate-window";
import { issueLinkFor } from "~/test/reset-links";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { formOf, newCredential, oldCredential } from "./credential";
import { SIGN_IN_TRIES } from "./sign-in-tries";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

afterAll(async () => {
	await adminDb.protectionKeySet.deleteMany({});
});

const PASSWORD = "Correct horse 1";
/** Less than the 30 seconds a pool left open holds a script after its work: one that takes longer has no status. */
const LONGEST_RUN_MS = 20_000;

function run(script: string, ...args: string[]) {
	const { DATABASE_URL, BETTER_AUTH_SECRET, PATH } = process.env;
	const { DATA_KEYS_WRITE, DATA_MASTER_KEY } = process.env;
	const out = spawnSync("node_modules/.bin/tsx", [script, ...args], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		timeout: LONGEST_RUN_MS,
		env: {
			NODE_ENV: "test",
			DOTENV_CONFIG_PATH: "/dev/null",
			PATH,
			DATABASE_URL,
			BETTER_AUTH_SECRET,
			DATA_KEYS_WRITE,
			DATA_MASTER_KEY,
		},
	});
	return { status: out.status, text: out.stdout + out.stderr };
}

async function account(protectionState: "OFF" | "ON" = "OFF") {
	const { user } = await createTestUser();
	await adminDb.user.update({
		where: { id: user.id },
		data: { protectionState },
	});
	await adminDb.account.create({
		data: {
			userId: user.id,
			accountId: user.id,
			providerId: "credential",
			password: await oldCredential(PASSWORD),
		},
	});
	return { id: user.id, email: user.email };
}
const stored = async (userId: string) =>
	(await adminDb.account.findFirstOrThrow({ where: { userId } })).password ??
	"";

describe("scripts/one-time-password.ts", () => {
	const script = "scripts/one-time-password.ts";
	const passwordIn = (text: string) =>
		/New password: (\S+)/.exec(text)?.[1] ?? "";

	it.each([
		["the new form", [], "argon2id"],
		["with --old, the form an older image reads", ["--old"], "old"],
	])(
		"writes %s, and its password signs in",
		async (_name, flags, form) => {
			const a = await account();
			await sessionFor(a.id);
			await issueLinkFor(a.id);
			const out = run(script, a.email.toUpperCase(), ...flags);
			expect(out.status, out.text).toBe(0);
			expect(formOf(await stored(a.id))).toBe(form);
			expect(await adminDb.session.count({ where: { userId: a.id } })).toBe(0);
			expect(
				await adminDb.passwordResetToken.count({ where: { userId: a.id } }),
			).toBe(0);
			expect(await signsIn(a.email, passwordIn(out.text))).toBe(true);
			expect(await accepts(a.email, PASSWORD)).toBe(false);
			const log = await adminDb.eventLog.findMany({
				where: { userId: a.id, eventType: "PASSWORD_RESET" },
			});
			expect(log.map((l) => l.metadata)).toEqual([{ reason: "owner_script" }]);
		},
		60_000,
	);

	it("changes nothing when the audit row cannot be written, as it says", async () => {
		const a = await account();
		await sessionFor(a.id);
		const row = await stored(a.id);
		await adminDb.$executeRawUnsafe(
			`CREATE FUNCTION refuse_audit_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no audit'; END $$`,
		);
		await adminDb.$executeRawUnsafe(
			`CREATE TRIGGER refuse_audit_test BEFORE INSERT ON "event_log" FOR EACH ROW WHEN (NEW."userId" = '${a.id}') EXECUTE FUNCTION refuse_audit_test()`,
		);
		try {
			const out = run(script, a.email);
			expect(out.status, out.text).toBe(1);
			expect(out.text).toContain("Nothing changed");
		} finally {
			await adminDb.$executeRawUnsafe(
				`DROP FUNCTION refuse_audit_test() CASCADE`,
			);
		}
		expect(await stored(a.id)).toBe(row);
		expect(await adminDb.session.count({ where: { userId: a.id } })).toBe(1);
	}, 60_000);

	it("refuses an account with keys or with protection on, and changes nothing", async () => {
		const keyed = await account();
		await adminDb.protectionKeySet.create({
			data: {
				userId: keyed.id,
				kdfSalt: new Uint8Array(16).fill(1),
				kdfMemoryKiB: 65536,
				kdfPasses: 3,
				publicKey: new Uint8Array(32).fill(2),
			},
		});
		for (const a of [keyed, await account("ON")]) {
			const row = await stored(a.id);
			const out = run(script, a.email);
			expect(out.status, out.text).toBe(1);
			expect(out.text.trim()).toBe(
				"Nothing changed: this account has Advanced protection keys",
			);
			expect(await stored(a.id)).toBe(row);
		}
		expect(
			await adminDb.protectionKeySet.count({ where: { userId: keyed.id } }),
		).toBe(1);
	}, 60_000);

	it("says so for an unknown address, and asks for exactly one", () => {
		const unknown = run(script, "nobody@pg-test.invalid");
		expect(unknown.status).toBe(1);
		expect(unknown.text).toContain("no account with a password");
		expect(run(script).status).toBe(2);
		expect(run(script, "--olld", "a@pg-test.invalid").status).toBe(2);
	}, 60_000);
});

describe("scripts/end-browser-sessions.ts", () => {
	it("ends web sessions only, and nothing without --apply", async () => {
		const a = await account();
		const phone = await sessionFor(a.id);
		const cli = await sessionFor(a.id, {
			scopes: "read",
			clientId: "retrospend-cli",
		});
		await sessionFor(a.id, {});
		await approvedDeviceCode(a.id);
		const left = async () =>
			(await adminDb.session.findMany({ where: { userId: a.id } }))
				.map((s) => s.token)
				.sort();

		const dry = run("scripts/end-browser-sessions.ts");
		expect(dry.status, dry.text).toBe(0);
		expect(await left()).toHaveLength(3);

		const done = run("scripts/end-browser-sessions.ts", "--apply");
		expect(done.status, done.text).toBe(0);
		expect(await left()).toEqual([phone, cli].map(rowToken).sort());
		expect(await deviceCodeRows(a.id)).toBe(1);
		expect(await adminDb.session.count({ where: { clientId: null } })).toBe(0);
	}, 60_000);

	/** An account signed in on the web from these addresses, whose password is known here. */
	async function signedInFrom(...from: { ip: string | null; ms?: number }[]) {
		const a = await account();
		const { secret, text } = madeCredential();
		await adminDb.account.updateMany({
			where: { userId: a.id },
			data: { password: newCredential(text) },
		});
		for (const { ip, ms = 86_400_000 } of from)
			await adminDb.session.create({
				data: {
					userId: a.id,
					token: randomBytes(16).toString("hex"),
					expiresAt: new Date(Date.now() + ms),
					ipAddress: ip,
				},
			});
		const signIn = async (address: string, password = secret) =>
			(
				await authPost(
					"/sign-in/email",
					{ email: a.email, password },
					{ "x-forwarded-for": address },
				)
			).status;
		return { ...a, signIn };
	}

	it("leaves the addresses people were signed in from known, though strangers guess", async () => {
		stayInWindow(SIGN_IN_TRIES.password.windowMs);
		const [home, mapped, old] = [
			"203.0.113.21",
			"203.0.113.22",
			"203.0.113.23",
		];
		const a = await signedInFrom(
			{ ip: home },
			{ ip: `::ffff:${mapped}` },
			{ ip: "2001:0db8:0021:0001:0000:0000:0000:0000" },
			{ ip: old, ms: -1_000 },
			{ ip: null },
			{ ip: "not an address" },
		);
		const done = run("scripts/end-browser-sessions.ts", "--apply");
		expect(done.status, done.text).toBe(0);
		expect(done.text).toContain("Live ones without an address: 2.");
		expect(await adminDb.session.count({ where: { userId: a.id } })).toBe(0);
		for (let i = 0; i <= SIGN_IN_TRIES.password.stranger; i++)
			await a.signIn(freshIp()["x-forwarded-for"], madeCredential().secret);

		for (const known of [old, "203.0.113.24", "unknown"])
			expect(await a.signIn(known), known).toBe(429);
		for (const known of [home, mapped, "2001:db8:21:1::7"]) {
			expect(await a.signIn(known), known).toBe(200);
			await adminDb.session.deleteMany({ where: { userId: a.id } });
		}
	}, 60_000);

	it("ends nothing when it cannot keep the addresses", async () => {
		const a = await signedInFrom({ ip: "203.0.113.31" });
		await adminDb.$executeRawUnsafe(
			`CREATE FUNCTION refuse_limit_test() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no limit'; END $$`,
		);
		await adminDb.$executeRawUnsafe(
			`CREATE TRIGGER refuse_limit_test BEFORE INSERT ON "api_rate_limit" FOR EACH ROW EXECUTE FUNCTION refuse_limit_test()`,
		);
		try {
			const out = run("scripts/end-browser-sessions.ts", "--apply");
			expect(out.status, out.text).toBe(1);
		} finally {
			await adminDb.$executeRawUnsafe(
				`DROP FUNCTION refuse_limit_test() CASCADE`,
			);
		}
		expect(await adminDb.session.count({ where: { userId: a.id } })).toBe(1);
	}, 60_000);
});
