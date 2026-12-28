/**
 * Where better-auth's sign-in meets the limits per account
 * (services/auth/sign-in-tries.ts): the password step, and the second one with
 * a two-factor or backup code. Requests only; a call in process is the server's
 * own.
 */
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { spendSignInPass } from "~/server/services/auth/sign-in-pass";
import {
	DEVICE_COOKIE,
	DEVICE_COOKIE_SECONDS,
	deviceCookieFor,
	rememberProvenSender,
	returnSignInTry,
	SignInTriesError,
	type SignInTry,
	spendSignInTry,
} from "~/server/services/auth/sign-in-tries";

const PASSWORD = "/sign-in/email";
const CODES = ["/two-factor/verify-totp", "/two-factor/verify-backup-code"];
const NEW_ACCOUNT = "/sign-up/email";

type Ctx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The tries of requests under way. */
const underWay = new WeakMap<Request, SignInTry>();

/** Whose second step this is, from the plugin's own signed cookie; null when it is none. */
async function challenged(ctx: Ctx): Promise<string | null> {
	const { context } = ctx;
	const challenge = await ctx.getSignedCookie(
		context.createAuthCookie("two_factor").name,
		context.secret,
	);
	if (!challenge) return null;
	const asked = await context.internalAdapter.findVerificationValue(challenge);
	return asked?.value ?? null;
}

async function spend(ctx: Ctx, request: Request): Promise<SignInTry | null> {
	if (ctx.path === PASSWORD) {
		const { email, password } = (ctx.body ?? {}) as Record<string, unknown>;
		if (typeof email !== "string") return null;
		if (typeof password === "string") {
			const passed = await spendSignInPass(email, password);
			if (passed) {
				// For the code that may follow, whose count strangers can use up too.
				await rememberProvenSender(passed, request.headers);
				return null;
			}
		}
		return spendSignInTry("password", { email }, request.headers);
	}
	const userId = await challenged(ctx);
	return userId ? spendSignInTry("code", { userId }, request.headers) : null;
}

/** The words for people are the client's, by the code. */
const refusal = (error: SignInTriesError) =>
	new APIError(
		"TOO_MANY_REQUESTS",
		error.known
			? {
					code: "SIGN_IN_TRIES",
					message: "Too many tries. Try again later, or reset your password.",
				}
			: {
					code: "SIGN_IN_TRIES_NEW_DEVICE",
					message:
						"Too many tries from new devices. Sign in where you did before, or reset your password.",
				},
		{ "Retry-After": String(error.retryAfterSeconds) },
	);

export const signInDoor = {
	id: "sign-in-door",
	hooks: {
		before: [
			{
				matcher: (ctx) =>
					ctx.path === PASSWORD || CODES.includes(ctx.path ?? ""),
				handler: createAuthMiddleware(async (ctx) => {
					if (!ctx.request) return;
					try {
						const spent = await spend(ctx, ctx.request);
						if (spent) underWay.set(ctx.request, spent);
					} catch (error) {
						throw error instanceof SignInTriesError ? refusal(error) : error;
					}
				}),
			},
		],
		after: [
			{
				matcher: (ctx) =>
					[PASSWORD, NEW_ACCOUNT, ...CODES].includes(ctx.path ?? ""),
				handler: createAuthMiddleware(async (ctx) => {
					const { returned, newSession } = ctx.context;
					if (!ctx.request || returned instanceof Error) return;
					const spent = underWay.get(ctx.request);
					if (spent) await returnSignInTry(spent);
					if (!newSession) return;
					// With two-factor the password step is half a sign-in: the plugin
					// takes its session away again.
					const { twoFactorEnabled } = newSession.user as {
						twoFactorEnabled?: boolean | null;
					};
					if (ctx.path === PASSWORD && twoFactorEnabled) return;
					ctx.setCookie(
						DEVICE_COOKIE,
						deviceCookieFor(ctx.request.headers, newSession.user.id),
						{
							...ctx.context.authCookies.sessionToken.attributes,
							maxAge: DEVICE_COOKIE_SECONDS,
						},
					);
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;
