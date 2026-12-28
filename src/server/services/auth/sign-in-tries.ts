/**
 * How often somebody may guess at one account, whatever addresses the guesses
 * come from. A limit by address alone lets whoever has a thousand addresses
 * guess a thousand times as often; a limit by account alone lets a stranger lock
 * the person out. So a guess is counted by what the sender is to the account:
 *
 * - A known device: it holds a cookie this server gave it when somebody signed
 *   in to this account on it. It has tries of its own.
 * - A known address: the account has an open session from it, or in the last day
 *   a reset link, the recovery key or an operator's password was used from it, or
 *   scripts/end-browser-sessions.ts ended a session from it. It has tries of its
 *   own.
 * - Everyone else shares one count for the account. A stranger can use it up,
 *   and then nobody new gets in for the rest of the window; the person signs in
 *   where they did before, or resets the password, which makes their address
 *   known. A password from the operator gets in once by itself (sign-in-pass.ts).
 *
 * Counted before the check and given back when it was right, so guesses side by
 * side all count and a person who knows the password spends nothing. An address
 * with no account is counted the same, so a refusal does not say whether there
 * is one.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { parseCookies } from "better-call";
import { db } from "~/server/db";
import { UNKNOWN } from "~/server/lib/client-address";
import { keyedHash } from "~/server/lib/keyed-hash";
import { plainAddress } from "~/server/lib/peer-address";
import { clientBucket, ipBucket } from "~/server/lib/rate-limiter";
import {
	consumeRateLimit,
	giveBackRateLimit,
} from "~/server/services/api-v1/rate-limit.service";
import { normalizeEmail } from "../protection-keys/prelogin";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Wrong ones allowed in a window: `stranger` for all of them together, `known` for each device or address. */
export const SIGN_IN_TRIES = {
	password: { stranger: 10, known: 20, windowMs: HOUR },
	/** Two-factor and backup codes, which only somebody with the password gets to. */
	code: { stranger: 30, known: 60, windowMs: DAY },
} as const;
export type SignInCheck = keyof typeof SIGN_IN_TRIES;

/** A counted try, for `returnSignInTry`. */
export interface SignInTry {
	key: string;
	windowStart: Date;
}

export class SignInTriesError extends Error {
	constructor(
		readonly known: boolean,
		readonly retryAfterSeconds: number,
	) {
		super("Too many tries");
	}
}

export const DEVICE_COOKIE = "retrospend.known_device";
/** What browsers keep a cookie for at most. */
export const DEVICE_COOKIE_SECONDS = 400 * 24 * 60 * 60;
/** Accounts one device stays known to: the last ones signed in to. */
const ACCOUNTS_PER_DEVICE = 5;

const markOf = (device: string, userId: string) =>
	keyedHash("knownDevice", `${device}|${userId}`);
const same = (a: string, b: string) =>
	a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** "<device>.<mark>.<mark>": a random name for the device, and one mark per account. */
function readDevice(headers: Headers): { device: string; marks: string[] } {
	const [device = "", ...marks] = (
		parseCookies(headers.get("cookie") ?? "").get(DEVICE_COOKIE) ?? ""
	).split(".");
	return /^[0-9a-f]{32}$/.test(device)
		? { device, marks: marks.slice(0, ACCOUNTS_PER_DEVICE) }
		: { device: "", marks: [] };
}

/** The cookie that makes this device known to the account, besides the ones it is known to. */
export function deviceCookieFor(headers: Headers, userId: string): string {
	const held = readDevice(headers);
	const device = held.device || randomBytes(16).toString("hex");
	const mine = markOf(device, userId);
	const others = held.marks.filter((mark) => !same(mark, mine));
	return [device, mine, ...others].slice(0, 1 + ACCOUNTS_PER_DEVICE).join(".");
}

const provenKey = (userId: string, bucket: string) =>
	`sign-in:proven:${userId}:${bucket}`;

async function rememberBucket(userId: string, bucket: string): Promise<void> {
	await consumeRateLimit(provenKey(userId, bucket), 1, HOUR);
}

/** After a reset link, the recovery key or an operator's password: whoever held it may sign in from here for a day. */
export const rememberProvenSender = (
	userId: string,
	headers: Headers,
): Promise<void> => rememberBucket(userId, clientBucket(headers));

/**
 * The same for the address of a session that is about to end for no fault of
 * the person: a sign-in from it was right. False for a session that holds no
 * address, which makes nothing known.
 */
export async function rememberSessionAddress(session: {
	userId: string;
	ipAddress: string | null;
}): Promise<boolean> {
	const address = plainAddress(session.ipAddress ?? "");
	if (!isIP(address)) return false;
	await rememberBucket(session.userId, ipBucket(address));
	return true;
}

async function isKnownAddress(userId: string, bucket: string) {
	if (bucket === UNKNOWN) return false;
	const now = Date.now();
	const sessions = await db.session.findMany({
		where: { userId, expiresAt: { gt: new Date(now) } },
		select: { ipAddress: true },
	});
	if (sessions.some((s) => s.ipAddress && ipBucket(s.ipAddress) === bucket))
		return true;
	const proven = await db.apiRateLimit.findUnique({
		where: { key: provenKey(userId, bucket) },
		select: { windowStart: true },
	});
	return !!proven && proven.windowStart.getTime() > now - DAY;
}

/** The sender's own count at this account, or null for a stranger. */
async function knownAs(
	headers: Headers,
	userId: string,
): Promise<string | null> {
	const { device, marks } = readDevice(headers);
	const mine = device && markOf(device, userId);
	if (mine && marks.some((mark) => same(mark, mine)))
		return `device:${userId}:${device}`;
	const bucket = clientBucket(headers);
	return (await isKnownAddress(userId, bucket))
		? `address:${userId}:${bucket}`
		: null;
}

/** Counts one guess at the account behind an address or a user id. Throws `SignInTriesError` when there is none left. */
export async function spendSignInTry(
	check: SignInCheck,
	account: { email: string } | { userId: string },
	headers: Headers,
): Promise<SignInTry> {
	const email = "email" in account ? normalizeEmail(account.email) : null;
	const userId =
		"userId" in account
			? account.userId
			: (
					await db.user.findUnique({
						where: { email: email ?? "" },
						select: { id: true },
					})
				)?.id;
	const known = userId ? await knownAs(headers, userId) : null;
	const key =
		known ??
		`stranger:${email === null ? userId : keyedHash("signInAddress", email)}`;
	const rule = SIGN_IN_TRIES[check];
	const decision = await consumeRateLimit(
		`sign-in:${check}:${key}`,
		known ? rule.known : rule.stranger,
		rule.windowMs,
	);
	if (!decision.allowed)
		throw new SignInTriesError(known !== null, decision.retryAfterSeconds);
	return {
		key: `sign-in:${check}:${key}`,
		windowStart: decision.windowStart,
	};
}

/** The guess was right. */
export const returnSignInTry = (spent: SignInTry): Promise<void> =>
	giveBackRateLimit(spent.key, spent.windowStart);
