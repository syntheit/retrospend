import { apiKey } from "@better-auth/api-key";
import { expo } from "@better-auth/expo";
import {
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
	usernameSchema,
} from "@retrospend/api-contract";
import {
	DEVICE_CLIENT_IDS,
	MOBILE_SCOPES,
	parseScopeList,
} from "@retrospend/api-contract/common";
import type { BetterAuthPlugin } from "better-auth";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { bearer, deviceAuthorization, twoFactor } from "better-auth/plugins";
import crypto from "crypto";
import { headers } from "next/headers";
import { env } from "~/env";
import {
	capDeviceScopes,
	DEFAULT_TOKEN_SCOPES,
	formatScopeList,
	isMobileAppRequest,
	MAX_SCOPE_LIST_LENGTH,
	MOBILE_CLIENT_ID,
} from "~/server/api/v1/scopes";
import { spendTryForPasswordCheck } from "~/server/better-auth/password-tries";
import { guardScopedSessions } from "~/server/better-auth/scoped-sessions";
import { db } from "~/server/db";
import { emailSubject } from "~/server/email-copy";
import { getVerificationEmailTemplate } from "~/server/email-templates";
import { CLIENT_HEADER, getClientIp } from "~/server/lib/client-address";
import { isEmailDeliveryEnabled } from "~/server/lib/email-delivery";
import { clientBucket, InMemoryRateLimiter } from "~/server/lib/rate-limiter";
import { sendEmail } from "~/server/mailer";
import { logEventAsync } from "~/server/services/audit.service";
import {
	checkNewPassword,
	hash,
	TypedPasswordError,
	verify,
} from "~/server/services/auth/credential";
import { seedDefaultCategories } from "~/server/services/category.service";
import { isHeldForUndo } from "~/server/services/email-change-undo";
import { migrateGuestDataForVerifiedUser } from "~/server/services/guest-migration.service";
import { cleanName } from "~/server/services/profile-name";
import { isInviteOnlyEnabled } from "~/server/services/settings";
import { USERNAME_RESERVATION_DAYS } from "~/server/services/username.service";

// ── Rate limiting for auth endpoints ──────────────────────────────────
const authRateLimiter = new InMemoryRateLimiter();

// Paths that should be rate-limited (login, signup, 2FA)
const RATE_LIMITED_AUTH_PATHS = [
	"/sign-in",
	"/sign-up",
	"/two-factor",
	"/forgot-password",
	"/reset-password",
	"/device/code",
];
const AUTH_RATE_LIMIT = 10; // requests per window
const AUTH_RATE_WINDOW_MS = 60_000; // 1 minute

const DAY_SECONDS = 24 * 60 * 60;

/**
 * Rejects a device authorization request for an unknown scope (RFC 8628
 * `invalid_scope`) before a code is issued.
 */
function assertKnownScopes(scope: string | undefined) {
	if (scope && scope.length > MAX_SCOPE_LIST_LENGTH) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_scope",
			error_description: "Too many scopes",
		});
	}
	const { unknown } = parseScopeList(scope);
	if (unknown.length > 0) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_scope",
			error_description: `Unknown scope: ${unknown.join(" ")}`,
		});
	}
}

/**
 * Client calls to the api-key plugin may not drop a key's expiry (update
 * with `expiresIn: null`) or pick their own prefix: every key expires, and
 * /api/v1 tells a key from a session token by the rsk_ prefix.
 */
function guardApiKeyRequest(path: string, body: unknown) {
	const fields = (body ?? {}) as { expiresIn?: unknown; prefix?: unknown };
	if (path === "/api-key/update" && fields.expiresIn === null) {
		throw new APIError("BAD_REQUEST", { message: "API keys always expire" });
	}
	if (path === "/api-key/create" && fields.prefix !== undefined) {
		throw new APIError("BAD_REQUEST", {
			message: "API keys use the rsk_ prefix",
		});
	}
}

/**
 * A sign-up whose password the server would not store as a usable one is
 * refused before anything is created (services/auth/credential.ts).
 */
function guardSignUpPassword(path: string, body: unknown) {
	if (path !== "/sign-up/email") return;
	const { password } = (body ?? {}) as { password?: unknown };
	// better-auth answers a missing one itself.
	if (typeof password !== "string") return;
	try {
		checkNewPassword(password);
	} catch (error) {
		throw new APIError("BAD_REQUEST", {
			message:
				error instanceof TypedPasswordError
					? "Reload the page and try again."
					: "Choose another password",
		});
	}
}

/**
 * A new account's username and name follow the profile's rules (usernameSchema,
 * cleanName); the username is stored in lower case and the name cleaned.
 */
function applyIdentityRules(user: { name: string; username?: unknown }) {
	const username = usernameSchema.safeParse(user.username);
	if (!username.success)
		throw new APIError("BAD_REQUEST", {
			message: username.error.issues[0]?.message,
		});
	user.username = username.data.toLowerCase();
	try {
		user.name = cleanName(user.name);
	} catch {
		throw new APIError("BAD_REQUEST", {
			message: "Enter a name of 1 to 100 characters",
		});
	}
}

/**
 * A picture comes from the upload route only. better-auth's sign-up would
 * store any web address as one, and the phones of the people who share with
 * the account would load it. No client sends one.
 */
function guardSignUpImage(path: string, body: unknown) {
	if (path !== "/sign-up/email") return;
	if ((body as { image?: unknown } | undefined)?.image === undefined) return;
	throw new APIError("BAD_REQUEST", {
		message: "Add a picture after signing up",
	});
}

/**
 * The device token endpoint creates a plain session; this stamps it with the
 * scopes the device asked for, capped to what the approver's own web session
 * can use, and its client id, before the token leaves the server. If the
 * update fails the request fails, so no unscoped device token is handed out.
 */
const scopeDeviceSession = createAuthMiddleware(async (ctx) => {
	if (ctx.path !== "/device/token") return;
	const newSession = ctx.context.newSession;
	const returned = ctx.context.returned as Record<string, unknown> | undefined;
	if (!newSession || !returned || returned instanceof Error) return;
	const role = (newSession.user as { role?: string }).role ?? "USER";
	const scopes = formatScopeList(
		capDeviceScopes(returned.scope as string | undefined, role),
	);
	await db.session.update({
		where: { id: newSession.session.id },
		data: {
			scopes,
			clientId: (ctx.body as { client_id?: string } | undefined)?.client_id,
		},
	});
	return ctx.json({ ...returned, scope: scopes });
});

/** Whether a get-session response is for a scoped (mobile or device) session. */
function isScopedSessionBody(body: unknown): boolean {
	const session = (body as { session?: { scopes?: unknown } } | null)?.session;
	return session?.scopes !== undefined && session.scopes !== null;
}

/**
 * Runs after the bearer plugin and decides what a response may hand out:
 * - `set-auth-token` (the session token, readable by scripts) only for a
 *   session row stamped as the mobile app's, or a device token response.
 *   Never from request headers, so a web session's token never leaks to a
 *   page script.
 * - no Set-Cookie at all on a session refresh asked with an Authorization
 *   header or by a scoped session: tokens sent as bearers refresh by bearer
 *   only, so no client turns a bearer into a signed cookie.
 */
const tokenHandout = {
	id: "token-handout",
	hooks: {
		after: [
			{
				matcher: () => true,
				handler: createAuthMiddleware(async (ctx) => {
					const responseHeaders = ctx.context.responseHeaders;
					if (!responseHeaders) return;
					// A refresh answered to a bearer (any Authorization header at
					// all) or to a scoped session never sets a cookie: otherwise a
					// token sent as a bearer comes back as a signed cookie.
					const requestHeaders = ctx.request?.headers ?? ctx.headers;
					if (
						ctx.path === "/get-session" &&
						(requestHeaders?.has("authorization") ||
							isScopedSessionBody(ctx.context.returned))
					) {
						responseHeaders.delete("set-cookie");
						responseHeaders.delete("set-auth-token");
						return;
					}
					const clientId = (
						ctx.context.newSession?.session as { clientId?: string | null }
					)?.clientId;
					if (ctx.path === "/device/token" || clientId === MOBILE_CLIENT_ID)
						return;
					responseHeaders.delete("set-auth-token");
				}),
			},
		],
	},
} satisfies BetterAuthPlugin;

export const auth = betterAuth({
	secret: env.BETTER_AUTH_SECRET,
	database: prismaAdapter(db, {
		provider: "postgresql", // or "sqlite" or "mysql"
	}),
	trustedOrigins: [
		env.PUBLIC_URL || env.NEXT_PUBLIC_APP_URL,
		// The Expo app's deep-link scheme (mobile sign-in and redirects).
		"retrospend://",
		...(env.TRUSTED_ORIGINS
			? env.TRUSTED_ORIGINS.split(",")
					.map((o) => o.trim())
					.filter(Boolean)
			: []),
	],
	// The route handler writes the address of client-address.ts into this
	// header, so the library's limiter and the session row have the same one.
	advanced: { ipAddress: { ipAddressHeaders: [CLIENT_HEADER] } },
	session: {
		expiresIn: 60 * 60 * 24 * 60, // 60 days
		updateAge: 60 * 60 * 24, // Refresh daily
		additionalFields: {
			// Set only on device-authorization sessions (scopeDeviceSession).
			scopes: { type: "string", required: false, input: false },
			clientId: { type: "string", required: false, input: false },
		},
	},
	emailAndPassword: {
		enabled: true,
		// better-auth's defaults (8 and 128) would refuse at sign-in a password
		// that the change and reset routes accepted up to 255 characters.
		minPasswordLength: PASSWORD_MIN_LENGTH,
		maxPasswordLength: PASSWORD_MAX_LENGTH,
		// The one owner of what is stored and how it is checked: sign-in, sign-up
		// and the two-factor routes that ask for the password.
		password: { hash, verify },
	},
	// Our own services are the only writers of the password hash (they check
	// for Advanced protection keys under a row lock). better-auth's own
	// password routes would write it around them; no client calls them
	// (reset runs through auth.requestPasswordReset and auth.resetPassword).
	// /verify-password is a password check that spends none of the tries
	// (account-security.service TRIES): a stolen cookie could guess with it.
	// The two-factor routes that check the password stay, and spend a try in the
	// before hook (password-tries.ts). The revoke routes would end sessions
	// around endSessions (password-writes.ts), which also ends device codes; no
	// client calls them (sessions end through /me/sessions).
	// /update-user writes the username, name and picture around the profile
	// routes (format, reserved names, the change cooldown); no client calls it.
	disabledPaths: [
		"/change-password",
		"/request-password-reset",
		"/reset-password",
		"/verify-password",
		"/revoke-session",
		"/revoke-sessions",
		"/revoke-other-sessions",
		"/update-user",
	],
	hooks: {
		before: createAuthMiddleware(async (context) => {
			guardSignUpPassword(context.path, context.body);
			guardSignUpImage(context.path, context.body);
			const requestHeaders = context.request?.headers ?? context.headers;
			const guarded = requestHeaders
				? await guardScopedSessions(
						context.path,
						requestHeaders,
						context.context.authCookies.sessionToken.name,
					)
				: null;
			// With a bearer, the endpoint sees no session cookie (see guardScopedSessions).
			const result = guarded ? { context: { headers: guarded } } : undefined;
			if (!context.request) return result;
			const path = new URL(context.request.url).pathname.replace(
				/^\/api\/auth/,
				"",
			);
			if (RATE_LIMITED_AUTH_PATHS.some((p) => path.startsWith(p))) {
				const ip = clientBucket(context.request.headers);
				if (
					!authRateLimiter.check(
						`auth_${path}_${ip}`,
						AUTH_RATE_LIMIT,
						AUTH_RATE_WINDOW_MS,
					)
				) {
					throw new APIError("TOO_MANY_REQUESTS", {
						message: "Rate limit exceeded. Please try again later.",
					});
				}
			}
			await spendTryForPasswordCheck({
				path,
				body: context.body,
				headers: context.request.headers,
				cookieName: context.context.authCookies.sessionToken.name,
			});
			guardApiKeyRequest(path, context.body);
			return result;
		}),
		after: scopeDeviceSession,
	},
	onAPIError: {
		onError: (error) => {
			// Log failed authentication attempts
			if (
				error &&
				typeof error === "object" &&
				"status" in error &&
				error.status === "UNAUTHORIZED"
			) {
				logEventAsync({
					eventType: "FAILED_LOGIN",
					metadata: {
						reason:
							"message" in error && typeof error.message === "string"
								? error.message
								: "Unknown error",
					},
				});
			}
		},
	},
	user: {
		// The one owner of what a person may set here: every field is
		// `input: false` unless they choose it themselves
		// (closed-fields.pg.test.ts names those).
		additionalFields: {
			// Chosen at sign-up, where the create hook below checks it.
			username: {
				type: "string",
				required: true,
			},
			role: {
				type: "string",
				required: true,
				defaultValue: "USER",
				input: false,
			},
			isActive: {
				type: "boolean",
				required: true,
				defaultValue: true,
				input: false,
			},
			// Read on every session so tRPC resolves the zone without a query.
			// Set by the first browser request and Settings, never by sign-up.
			timeZone: {
				type: "string",
				required: false,
				input: false,
			},
			// Advanced protection state, read by the access guard. input: false
			// so sign-up and updateUser can never set it; it changes on the
			// owner connection only. Not required: the column has a database default.
			protectionState: {
				type: "string",
				required: false,
				input: false,
			},
		},
	},
	databaseHooks: {
		user: {
			create: {
				before: async (user) => {
					applyIdentityRules(user);

					// Check if username is already taken
					if (user.username) {
						const existingUsername = await db.user.findUnique({
							where: { username: user.username as string },
						});
						if (existingUsername) {
							throw new APIError("BAD_REQUEST", {
								message: "Username is already taken",
							});
						}

						// Check if username is reserved by another user (within reservation period)
						const reservationCutoff = new Date();
						reservationCutoff.setDate(
							reservationCutoff.getDate() - USERNAME_RESERVATION_DAYS,
						);
						const reserved = await db.usernameHistory.findUnique({
							where: { previousUsername: user.username as string },
							select: { changedAt: true },
						});
						if (reserved && reserved.changedAt > reservationCutoff) {
							throw new APIError("BAD_REQUEST", {
								message: "Username is not available",
							});
						}
					}

					// The old address of an email change that can still be undone
					// belongs to that account: answered like any address in use.
					if (await isHeldForUndo(user.email))
						throw new APIError("UNPROCESSABLE_ENTITY", {
							code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
							message: "User already exists. Use another email.",
						});

					// Check if invite-only mode is enabled
					const inviteOnlyEnabled = await isInviteOnlyEnabled();

					if (inviteOnlyEnabled) {
						// Check invite code for new users
						const headersList = await headers();
						const inviteCode = headersList
							.get("cookie")
							?.split(";")
							.find((c) => c.trim().startsWith("retro_invite_code="))
							?.split("=")[1];

						if (!inviteCode) {
							throw new Error("Invite code required for new users");
						}

						// Verify invite code exists, is active, and unused
						const validInvite = await db.inviteCode.findFirst({
							where: {
								code: inviteCode,
								isActive: true,
								usedById: null,
								OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
							},
						});

						if (!validInvite) {
							throw new Error("Invalid or expired invite code");
						}
					}
				},
				after: async (user) => {
					// Check if invite-only mode is enabled
					const inviteOnlyEnabled = await isInviteOnlyEnabled();

					let inviteCode: string | undefined;
					if (inviteOnlyEnabled) {
						// Mark invite code as used
						const headersList = await headers();
						inviteCode = headersList
							.get("cookie")
							?.split(";")
							.find((c) => c.trim().startsWith("retro_invite_code="))
							?.split("=")[1];

						if (inviteCode) {
							// Atomic conditional update to prevent TOCTOU race conditions
							const result = await db.$executeRaw`
								UPDATE "invite_code"
								SET "usedById" = ${user.id}, "usedAt" = NOW(), "isActive" = false
								WHERE "code" = ${inviteCode} AND "usedById" IS NULL AND "isActive" = true
							`;
							if (result === 0) {
								console.warn(
									`An invite code was already consumed (race condition) for user ${user.id}`,
								);
							}
						}
					}

					// First Born Logic: Promote first user to ADMIN
					const userCount = await db.user.count();
					const isFirst = userCount === 1;
					if (isFirst) {
						await db.user.update({
							where: { id: user.id },
							data: { role: "ADMIN" },
						});
					}

					// Seed default categories for the new user, written as that user
					await seedDefaultCategories(db, user.id);

					// Email Verification Logic
					if (!(await isEmailDeliveryEnabled())) {
						// No mail can prove the address (no SMTP, or the admin
						// turned email off). The account works without it, but
						// collects no guest data until an admin marks it verified.
						// Nobody could mark the first one, the server's own admin.
						if (isFirst)
							await db.user.update({
								where: { id: user.id },
								data: { emailVerified: true },
							});
					} else {
						// Ensure emailVerified is null
						await db.user.update({
							where: { id: user.id },
							data: { emailVerified: false },
						});

						// Generate verification token
						const token = crypto.randomBytes(32).toString("hex");
						const expires = new Date(Date.now() + 1000 * 60 * 60 * 24); // 24 hours

						// Insert into VerificationToken table
						await db.verificationToken.create({
							data: {
								identifier: user.email,
								token,
								expires,
							},
						});

						// Dispatch email
						const verifyUrl = `${env.PUBLIC_URL || env.NEXT_PUBLIC_APP_URL || "http://localhost:1997"}/auth/verify?token=${token}`;
						const htmlContent = getVerificationEmailTemplate(verifyUrl);

						await sendEmail(user.email, emailSubject.verifyEmail, htmlContent);
					}

					// Log account creation and invite usage
					const headersList = await headers();
					const ipAddress = getClientIp(headersList);
					const userAgent = headersList.get("user-agent") ?? undefined;

					logEventAsync({
						eventType: "ACCOUNT_CREATED",
						userId: user.id,
						ipAddress,
						userAgent,
						metadata: {
							username: user.username as string,
							email: user.email,
							role: user.role as string,
						},
					});

					// Log invite usage if invite code was used
					if (inviteCode) {
						logEventAsync({
							eventType: "INVITE_USED",
							userId: user.id,
							ipAddress,
							userAgent,
							metadata: {
								inviteCode,
								username: user.username as string,
								email: user.email,
							},
						});
					}

					// Absorb guest sessions and ghosts with this email, but only once
					// the email is verified: only the first account of a server without
					// email is, here. For the rest this is a no-op and runs from
					// auth.verifyEmail or the admin's action.
					// The helper re-reads emailVerified and never throws.
					await migrateGuestDataForVerifiedUser(db, user.id, {
						ipAddress,
						userAgent,
					});
				},
			},
		},
		session: {
			create: {
				before: async (session, ctx) => {
					// Kill Switch Logic: Block sign-in for inactive users
					const user = await db.user.findUnique({
						where: { id: session.userId },
						select: { isActive: true },
					});

					if (!user?.isActive) {
						throw new Error("Account is deactivated");
					}

					// The Expo app gets the mobile scopes (every scope; admin
					// stays inert unless the user has the admin role) stamped on its session, so they hold
					// whether it sends the token as a bearer or as a cookie. Device
					// sessions are stamped after /device/token instead.
					const requestHeaders = ctx?.request?.headers ?? ctx?.headers;
					if (
						ctx?.path !== "/device/token" &&
						isMobileAppRequest(requestHeaders)
					) {
						return {
							data: {
								...session,
								scopes: formatScopeList(MOBILE_SCOPES),
								clientId: MOBILE_CLIENT_ID,
							},
						};
					}
				},
				after: async (session) => {
					// Log successful login
					const headersList = await headers();
					logEventAsync({
						eventType: "SUCCESSFUL_LOGIN",
						userId: session.userId,
						ipAddress: session.ipAddress || getClientIp(headersList),
						userAgent:
							session.userAgent ?? headersList.get("user-agent") ?? undefined,
						metadata: {
							sessionId: session.id,
						},
					});

					// A guest or ghost migration that failed on a key problem (the
					// hash could not be made) is retried at the next sign-in. It is
					// idempotent, re-reads emailVerified, never throws and logs a
					// stable code, so it is not awaited.
					void migrateGuestDataForVerifiedUser(db, session.userId, {
						ipAddress: session.ipAddress ?? undefined,
						userAgent: session.userAgent ?? undefined,
					});
				},
			},
		},
	},
	plugins: [
		twoFactor({
			issuer: "Retrospend",
		}),
		// Mobile: `Authorization: Bearer <session token>` (token from the
		// set-auth-token header at sign-in) and the Expo origin handling.
		bearer(),
		tokenHandout,
		expo(),
		// Personal access tokens for scripts and integrations: shown once,
		// stored hashed, always expiring. Scopes live in `permissions` and can
		// only be set server side; /api/v1 enforces them and rate limits keys
		// in Postgres, so the plugin's own limiter is off.
		apiKey({
			defaultPrefix: "rsk_",
			requireName: true,
			keyExpiration: {
				defaultExpiresIn: 90 * DAY_SECONDS,
				minExpiresIn: 1,
				maxExpiresIn: 365,
			},
			rateLimit: { enabled: false },
			permissions: {
				defaultPermissions: { scopes: [...DEFAULT_TOKEN_SCOPES] },
			},
		}),
		// RFC 8628 for the later CLI and desktop clients; users approve at /device.
		deviceAuthorization({
			verificationUri: "/device",
			expiresIn: "30m",
			interval: "5s",
			validateClient: (clientId) => DEVICE_CLIENT_IDS.includes(clientId),
			onDeviceAuthRequest: (_clientId, scope) => assertKnownScopes(scope),
		}),
	],
	baseURL: env.PUBLIC_URL || env.NEXT_PUBLIC_APP_URL || "http://localhost:1997",
});

type InferredSession = typeof auth.$Infer.Session;
export type Session = {
	session: InferredSession["session"];
	user: InferredSession["user"] & {
		username: string;
		role: string;
		isActive: boolean;
	};
};
