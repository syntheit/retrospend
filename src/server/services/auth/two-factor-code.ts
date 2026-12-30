/**
 * The two-factor code itself: RFC 6238 (SHA-1, 6 digits, 30 seconds) with one
 * step of clock drift either way, as better-auth's plugin accepts it, over the
 * secret the plugin keeps (encrypted under the auth secret). The tests check it
 * against the plugin's own code generator.
 *
 * The plugin also reads secrets brought in from elsewhere, stored as
 * `base32:<secret>`. This server makes every secret itself and none like that,
 * so one is refused: its codes would open a sign-in here without being spent.
 *
 * A code opens one sign-in. The plugin takes the same one for as long as it is
 * right, up to a minute and a half, so whoever saw it typed (and has the
 * password) could sign in with it too. `refuseSpentCode` runs before the
 * plugin's own check and takes the code's 30 seconds for this account and secret, for good.
 *
 * Only a sign-in spends. Turning two-factor on proves the app that makes the
 * codes to a session that is open already, turning it off asks the password,
 * and turning on Advanced protection asks for a code right after the sign-in it
 * needs: a code that did one of these, or signed in just before, stays good for
 * the other.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { APIError, type createAuthMiddleware } from "better-auth/api";
import { symmetricDecrypt } from "better-auth/crypto";
import { TWO_FACTOR_ERROR_CODES } from "better-auth/plugins";
import { db } from "~/server/db";
import { consumeRateLimit } from "~/server/services/api-v1/rate-limit.service";

/** better-auth's `secretConfig`. */
type AuthSecret = Parameters<typeof symmetricDecrypt>[0]["key"];

const PERIOD_MS = 30_000;
const DIGITS = 6;

/** RFC 4226: the code for one counter. The key is the secret's UTF-8 bytes, as the plugin does. */
function hotp(secret: string, counter: number): string {
	const message = Buffer.alloc(8);
	message.writeBigUInt64BE(BigInt(counter));
	const mac = createHmac("sha1", Buffer.from(secret, "utf8"))
		.update(message)
		.digest();
	const offset = (mac[mac.length - 1] ?? 0) & 15;
	const value = mac.readUInt32BE(offset) & 0x7fffffff;
	return String(value % 10 ** DIGITS).padStart(DIGITS, "0");
}

/** The 30 seconds (counted since 1970) whose code of this account `code` is, now or a step off, and of which secret; null when it is none. */
export async function stepOfCode(
	key: AuthSecret,
	userId: string,
	code: string,
	now = Date.now(),
): Promise<{ step: number; secretId: string } | null> {
	const row = await db.twoFactor.findFirst({
		where: { userId },
		select: { secret: true, verified: true },
	});
	// Not set counts as verified, as in the plugin.
	if (!row || row.verified === false) return null;
	const secret = await symmetricDecrypt({ key, data: row.secret });
	if (secret.startsWith("base32:"))
		throw new Error("A two-factor secret this server did not make");
	const counter = Math.floor(now / PERIOD_MS);
	const given = Buffer.from(code, "utf8");
	let matched: number | null = null;
	for (const step of [counter - 1, counter, counter + 1]) {
		const expected = Buffer.from(hotp(secret, step), "utf8");
		if (given.length === expected.length && timingSafeEqual(given, expected))
			matched = step;
	}
	return matched === null
		? null
		: { step: matched, secretId: secretIdOf(row.secret) };
}

/** Tells a secret from the one an account had before, by its stored (encrypted) form. */
const secretIdOf = (stored: string) =>
	createHash("sha256").update(stored).digest("hex").slice(0, 16);

/**
 * Takes the code for one sign-in to this account. False when it opened one
 * already. A wrong code is not spent: the plugin refuses and counts it.
 *
 * The counter is the rate limiter's row, whose one upsert lets one of two at
 * once through. Its window is the code's own step, whenever it is asked, so it
 * never starts again; the limiter prunes it a day later.
 */
async function spendCode(
	key: AuthSecret,
	userId: string,
	code: string,
): Promise<boolean> {
	const found = await stepOfCode(key, userId, code);
	if (found === null) return true;
	const { allowed } = await consumeRateLimit(
		`totp:${userId}:${found.secretId}:${found.step}`,
		1,
		PERIOD_MS,
		new Date(found.step * PERIOD_MS),
	);
	return allowed;
}

type AuthContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * For hooks.before: a sign-in answered with a code that opened one before hears
 * what a wrong code hears. The account is the one whose password was just
 * right, read from the plugin's own signed cookie as the plugin reads it; the
 * plugin opens a session for nobody without that cookie.
 */
export async function refuseSpentCode(ctx: AuthContext): Promise<void> {
	if (ctx.path !== "/two-factor/verify-totp") return;
	const code = (ctx.body as { code?: unknown } | undefined)?.code;
	if (typeof code !== "string") return;
	const { context } = ctx;
	const challenge = await ctx.getSignedCookie(
		context.createAuthCookie("two_factor").name,
		context.secret,
	);
	if (!challenge) return;
	const asked = await context.internalAdapter.findVerificationValue(challenge);
	if (!asked) return;
	if (!(await spendCode(context.secretConfig, asked.value, code)))
		throw APIError.from("UNAUTHORIZED", TWO_FACTOR_ERROR_CODES.INVALID_CODE);
}
