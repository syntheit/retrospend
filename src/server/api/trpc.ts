/**
 * YOU PROBABLY DON'T NEED TO EDIT THIS FILE, UNLESS:
 * 1. You want to modify request context (see Part 1).
 * 2. You want to create a new middleware or type of procedure (see Part 3).
 *
 * TL;DR - This is where all the tRPC server stuff is created and plugged in. The pieces you will
 * need to use are documented accordingly near the end.
 */

import { createHash } from "node:crypto";
import { isProtected } from "@retrospend/api-contract/protection-state";
import { CategoryMergeRefusal } from "@retrospend/domain/category-merge/refusals";
import { CategoryChangedError } from "@retrospend/domain/category-version";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	AmountRefusedError,
	CategoryNotFoundError,
	EditRefusal,
} from "@retrospend/domain/expense-write/refusals";
import { IdTakenError } from "@retrospend/domain/id-taken";
import { MissingRateError } from "@retrospend/domain/money";
import { RecurringRefusal } from "@retrospend/domain/recurring-post/refusals";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { errorFormatter } from "~/server/api/error-formatter";
import { KeyRefusedError, runKeyed } from "~/server/api/keyed-write";
import { TRPC_ALLOWED } from "~/server/api/protection/allowed";
import { assertAllowed } from "~/server/api/protection/guard";
import { uniqueViolation } from "~/server/api/unique-violation";
import type { Session } from "~/server/better-auth/config";
import { getWebSession } from "~/server/better-auth/web-session";
import { assertNoSealedText } from "~/server/crypto/response-guard";
import { createUserScopedDb, db } from "~/server/db";
import { lostRace } from "~/server/db-contention";
import { BUSY_MESSAGE, TransactionTimeoutError } from "~/server/db-tx";
import { describeError } from "~/server/error-code";
import {
	type AdminListView,
	isFirstPage,
	logAdminProcedure,
	recordAdminListView,
} from "~/server/services/admin-access.service";
import { ENVELOPE_REFUSAL } from "~/server/services/envelope/refusal-map";
import { ensureUserKeyringWhenSealing } from "~/server/services/keys/data-key.service";
import { PreviewBusyError } from "~/server/services/preview/busy";
import {
	claimTimeZone,
	resolveTimeZone,
} from "~/server/services/user-time-zone";
import { requestTimeZone } from "~/server/time-zone";
import type { ParticipantType } from "~prisma";

export type GuestParticipant = {
	participantType: Extract<ParticipantType, "guest">;
	participantId: string;
	projectScope: string;
};

export type UserParticipant = {
	participantType: Extract<ParticipantType, "user">;
	participantId: string;
};

/**
 * Anonymous viewer: authenticated solely by a valid VIEWER-role magic link.
 * No GuestSession is created; the link ID is validated on every request.
 */
export type ViewerLinkParticipant = {
	participantType: "viewerLink";
	participantId: string; // the MagicLink.id
	projectScope: string; // MagicLink.projectId
};

export type Participant =
	| UserParticipant
	| GuestParticipant
	| ViewerLinkParticipant;

/** Participants that can perform write operations (CONTRIBUTOR+). */
export type WritableParticipant = UserParticipant | GuestParticipant;

/**
 * Narrows participant to a writable type, throwing FORBIDDEN for viewer-link
 * participants who only have read access.
 */
export function assertWritableParticipant(
	participant: Participant,
): WritableParticipant {
	if (participant.participantType === "viewerLink") {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "Viewers cannot modify data",
		});
	}
	return participant;
}

/**
 * Assert that a guest's project scope matches the requested projectId.
 * No-op for user participants.
 */
export function assertGuestProjectScope(
	participant: Participant,
	projectId: string,
): void {
	if (
		(participant.participantType === "guest" ||
			participant.participantType === "viewerLink") &&
		participant.projectScope !== projectId
	) {
		throw new TRPCError({ code: "FORBIDDEN" });
	}
}

/**
 * 1. CONTEXT
 *
 * This section defines the "contexts" that are available in the backend API.
 *
 * These allow you to access things when processing a request, like the database, the session, etc.
 *
 * This helper generates the "internals" for a tRPC context. The API handler and RSC clients each
 * wrap this and provides the required context.
 *
 * @see https://trpc.io/docs/server/context
 */
export const createTRPCContext = async (opts: {
	headers: Headers;
	/**
	 * The key a web save was sent under. Only the HTTP route sets it: a v1
	 * request's headers reach the procedures it runs (trpc-bridge.ts), so a key
	 * read from the headers further in would be claimed a second time.
	 */
	keyed?: string;
}) => {
	const session = await getWebSession(opts.headers);
	return {
		db,
		session,
		...opts,
	};
};

/**
 * `guardedByV1` is set by the v1 bridge alone (trpc-bridge.ts), after its
 * route ran the protection guard. No request context carries it.
 */
type Context = Awaited<ReturnType<typeof createTRPCContext>> & {
	guardedByV1?: true;
};

/**
 * 2. INITIALIZATION
 *
 * This is where the tRPC API is initialized, connecting the context and transformer. We also parse
 * ZodErrors so that you get typesafety on the frontend if your procedure fails due to validation
 * errors on the backend.
 */
const t = initTRPC
	.context<() => Promise<Context>>()
	// `public` marks a procedure that needs no session, so the protection
	// allowlist test can pin the set instead of guessing it.
	.meta<{ public?: boolean }>()
	.create({
		transformer: superjson,
		errorFormatter,
	});

/**
 * Create a server-side caller.
 *
 * @see https://trpc.io/docs/server/server-side-calls
 */
export const createCallerFactory = t.createCallerFactory;

/**
 * 3. ROUTER & PROCEDURE (THE IMPORTANT BIT)
 *
 * These are the pieces you use to build your tRPC API. You should import these a lot in the
 * "/src/server/api/routers" directory.
 */

/**
 * This is how you create new routers and sub-routers in your tRPC API.
 *
 * @see https://trpc.io/docs/router
 */
export const createTRPCRouter = t.router;

/** One namespace from several routers (a v2 read beside today's router). */
export const mergeRouters = t.mergeRouters;

/**
 * Middleware for timing procedure execution and adding an artificial delay in development.
 *
 * You can remove this if you don't like it, but it can help catch unwanted waterfalls by simulating
 * network latency that would occur in production but not in local development.
 */
const timingMiddleware = t.middleware(async ({ next }) => {
	const _start = Date.now();

	if (t._config.isDev) {
		// artificial delay in dev
		const waitMs = Math.floor(Math.random() * 400) + 100;
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	}

	const result = await next();

	// A conversion with no exchange rate is a user-facing problem (sync rates
	// or pick another currency), not a server crash.
	if (!result.ok && result.error.cause instanceof MissingRateError) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}

	// A preview that lost to a concurrent write twice wrote nothing: ask again.
	// The code is `preview_busy` (error-formatter.ts), not a crash.
	// So did a write that ran out of time waiting for someone else's (`busy`).
	if (
		!result.ok &&
		(result.error.cause instanceof PreviewBusyError ||
			result.error.cause instanceof TransactionTimeoutError)
	) {
		throw new TRPCError({
			code: "SERVICE_UNAVAILABLE",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}

	// And one that lost to somebody else's: rolled back, so it can be sent again.
	if (!result.ok && lostRace(result.error.cause)) {
		throw new TRPCError({
			code: "SERVICE_UNAVAILABLE",
			message: BUSY_MESSAGE,
			cause: new TransactionTimeoutError({ cause: result.error.cause }),
		});
	}

	// The expense write rules refuse with typed errors the domain owns. A bad
	// category is FORBIDDEN on every tRPC procedure, as before; v1 answers by
	// the code the error carries (v1/core/serve.ts).
	if (!result.ok && result.error.cause instanceof CategoryNotFoundError) {
		throw new TRPCError({
			code: "FORBIDDEN",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	// A row the edit cannot reach, or money an account leg pins.
	if (!result.ok && result.error.cause instanceof EditRefusal) {
		throw new TRPCError({
			code:
				result.error.cause.kind === "notFound" ? "NOT_FOUND" : "BAD_REQUEST",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	// Confirming or skipping a recurring period: the codes it always had.
	if (!result.ok && result.error.cause instanceof RecurringRefusal) {
		throw new TRPCError({
			code: result.error.cause.kind === "not_found" ? "NOT_FOUND" : "CONFLICT",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	// A category merge or delete the budget refuses; the web words it by its code.
	if (!result.ok && result.error.cause instanceof CategoryMergeRefusal) {
		throw new TRPCError({
			code: "CONFLICT",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	// A category write that named a version the category no longer has, or an id
	// its own account already holds: the codes `category_changed` and `id_taken`.
	if (
		!result.ok &&
		(result.error.cause instanceof CategoryChangedError ||
			result.error.cause instanceof IdTakenError)
	) {
		throw new TRPCError({
			code: "CONFLICT",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	// A budget engine refusal that reaches a procedure outside envelopeProcedure
	// (a plan batch undone with a deleted income, a recurring income confirmed):
	// the code of the shared map, as on the envelope procedures, not a crash.
	if (!result.ok && result.error.cause instanceof EnvelopeError) {
		throw new TRPCError({
			code: ENVELOPE_REFUSAL[result.error.cause.code].trpc,
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}
	if (!result.ok && result.error.cause instanceof AmountRefusedError) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: result.error.cause.message,
			cause: result.error.cause,
		});
	}

	// A unique key violation is a conflict the caller can read (a taken client
	// id: an earlier try got through; a restore token used twice), not a crash.
	// The database's own text stays in the cause, which never leaves the server.
	const taken = !result.ok && uniqueViolation(result.error.cause);
	if (taken) {
		throw new TRPCError({
			code: "CONFLICT",
			message: taken.message,
			cause: result.error.cause,
		});
	}

	return result;
});

/**
 * In tests, fails any response that carries a sealed value: every text a
 * procedure returns must have been opened.
 */
const sealedTextGuard = t.middleware(async ({ next }) => {
	const result = await next();
	if (result.ok) assertNoSealedText(result.data, "tRPC");
	return result;
});

/**
 * Advanced protection, deny by default: a signed-in account that is not OFF
 * may call only the procedures TRPC_ALLOWED names. It sits on the base so
 * public procedures are covered too, and it runs before every other
 * middleware that could write (the keyring, the time zone claim), so a
 * refusal leaves nothing behind. Guests have no session user: never protected.
 */
const protectionGuard = t.middleware(async ({ ctx, path, next }) => {
	const user = ctx.session?.user;
	if (user && !ctx.guardedByV1)
		assertAllowed(isProtected(user.protectionState), path, TRPC_ALLOWED);
	return next();
});

/** Every procedure builder starts here. */
const baseProcedure = t.procedure
	.use(timingMiddleware)
	.use(sealedTextGuard)
	.use(protectionGuard);

/**
 * For the builders that also answer people without an account: a key belongs
 * to an account, and one that is ignored would leave its sender unprotected.
 */
const refuseKey = t.middleware(({ ctx, next }) => {
	if (ctx.keyed !== undefined)
		throw new KeyRefusedError("This request takes no Idempotency-Key");
	return next();
});

/**
 * Public (unauthenticated) procedure
 *
 * This is the base piece you use to build new queries and mutations on your tRPC API. It does not
 * guarantee that a user querying is authorized, but you can still access user session data if they
 * are logged in.
 */
export const publicProcedure = baseProcedure
	.use(refuseKey)
	.meta({ public: true });

/**
 * Protected (authenticated) procedure
 *
 * If you want a query or mutation to ONLY be accessible to logged in users, use this. It verifies
 * the session is valid, the user is active, and guarantees `ctx.session.user` is not null.
 *
 * @see https://trpc.io/docs/procedures
 */
export const protectedProcedure = baseProcedure
	.use(async ({ ctx, next }) => {
		if (!ctx.session?.user) {
			throw new TRPCError({ code: "UNAUTHORIZED" });
		}

		// isActive comes from the user row, which better-auth loads on every
		// getSession (no cookie cache is configured), so a disabled user is
		// rejected on their next request. admin.disableUser also deletes the
		// user's sessions, and session.create.before blocks new sign-ins.
		if (!ctx.session.user.isActive) {
			throw new TRPCError({ code: "UNAUTHORIZED" });
		}

		// When sealing, the user's key exists before any transaction needs it.
		await ensureUserKeyringWhenSealing(ctx.session.user.id);
		const userDb = createUserScopedDb(ctx.session.user.id);
		const requestZone = requestTimeZone(ctx.headers);
		const storedZone = ctx.session.user.timeZone;
		// A failed claim only means the next request tries again; it must
		// never fail the request it rides on.
		try {
			await claimTimeZone(userDb, ctx.session.user.id, storedZone, requestZone);
		} catch (error) {
			console.error("[time-zone] could not store the browser's zone", describeError(error));
		}

		return next({
			ctx: {
				// infers the `session` as non-nullable with additional user fields
				session: ctx.session as Session,
				db: userDb,
				// The user's IANA zone for day and month bucketing
				timeZone: resolveTimeZone(storedZone, requestZone),
			},
		});
	})
	// Last, so everything built on it is covered, and before any input is checked.
	.use(async ({ ctx, path, type, getRawInput, next }) =>
		ctx.keyed === undefined
			? next()
			: runKeyed(
					{
						db: ctx.db,
						userId: ctx.session.user.id,
						key: ctx.keyed,
						path,
						type,
						input: await getRawInput(),
					},
					() => next(),
				),
	);

/**
 * Admin procedure
 *
 * If you want a query or mutation to ONLY be accessible to admin users, use this. It verifies
 * the user is authenticated and has ADMIN role.
 */
export const adminProcedure = protectedProcedure.use(async (opts) => {
	const { ctx, next } = opts;
	if (ctx.session.user.role !== "ADMIN") {
		throw new TRPCError({ code: "UNAUTHORIZED" });
	}
	// Restore global db so admin queries run as superuser, bypassing RLS
	// for legitimate cross-user data access.
	const result = await next({ ctx: { db } });
	// An admin action on a person's account is written to their access log
	// only once it has succeeded: a refused or invalid one leaves no entry.
	if (result.ok) {
		await logAdminProcedure(db, {
			path: opts.path,
			adminId: ctx.session.user.id,
			rawInput: await opts.getRawInput(),
		});
	}
	return result;
});

/**
 * Admin procedure for a list that spans many people. Once the read has
 * succeeded, the first page is one event in the admin audit (not an entry in
 * anyone's own access log); a refused or invalid request writes nothing.
 * A list filtered to one person is a per-person read instead: log it with
 * recordAdminRead.
 */
export const adminListProcedure = (view: AdminListView) =>
	adminProcedure.use(async (opts) => {
		const result = await opts.next();
		if (result.ok) {
			await recordAdminListView(db, {
				adminId: opts.ctx.session.user.id,
				view,
				firstPage: isFirstPage(await opts.getRawInput()),
			});
		}
		return result;
	});

/**
 * Guest-or-protected procedure
 *
 * Accepts either a regular user session (same as protectedProcedure) or a
 * guest session token via the `x-guest-token` request header.
 *
 * Provides `ctx.participant` (discriminated union of user/guest) in addition
 * to `ctx.db`.
 *
 * - User callers: user-scoped db (RLS enforced), participant.participantType = "user"
 * - Guest callers: global db (RLS bypassed, app-level auth via assertGuestProjectScope),
 *   participant.participantType = "guest", participant.projectScope = the guest's project
 *
 * Procedures using this must call assertGuestProjectScope(ctx.participant, projectId)
 * before accessing any project data.
 */
export const guestOrProtectedProcedure = baseProcedure
	.use(refuseKey)
	.use(async ({ ctx, next }) => {
		// Try regular user session first
		if (ctx.session?.user && ctx.session.user.isActive) {
			await ensureUserKeyringWhenSealing(ctx.session.user.id);
			const userDb = createUserScopedDb(ctx.session.user.id);
			return next({
				ctx: {
					session: ctx.session as Session,
					db: userDb,
					participant: {
						participantType: "user" as const,
						participantId: ctx.session.user.id,
					} as Participant,
				},
			});
		}

		// No valid user session; check for guest token
		const guestToken = ctx.headers.get("x-guest-token");
		if (guestToken) {
			const hashedToken = createHash("sha256").update(guestToken).digest("hex");

			const guestSession = await ctx.db.guestSession.findUnique({
				where: { sessionToken: hashedToken },
				select: { id: true, projectId: true, lastActiveAt: true },
			});

			if (guestSession) {
				// Enforce 90-day inactivity expiry.
				const GUEST_MAX_INACTIVE_MS = 90 * 24 * 60 * 60 * 1000;
				if (
					Date.now() - guestSession.lastActiveAt.getTime() <=
					GUEST_MAX_INACTIVE_MS
				) {
					// Update lastActiveAt (best-effort)
					await ctx.db.guestSession
						.update({
							where: { id: guestSession.id },
							select: { id: true },
							data: { lastActiveAt: new Date() },
						})
						.catch(() => undefined);

					return next({
						ctx: {
							// Global db for guests: RLS bypassed; app-level auth
							// enforced by assertGuestProjectScope and requireProjectRole.
							db: ctx.db,
							session: undefined,
							participant: {
								participantType: "guest" as const,
								participantId: guestSession.id,
								projectScope: guestSession.projectId,
							} as Participant,
						},
					});
				}
			}
		}

		// No valid guest token; check for anonymous viewer link (VIEWER role only,
		// no registration required).
		const viewerLinkId = ctx.headers.get("x-viewer-link-id");
		if (viewerLinkId) {
			const link = await ctx.db.magicLink.findUnique({
				where: { id: viewerLinkId },
				select: {
					projectId: true,
					roleGranted: true,
					isActive: true,
					expiresAt: true,
					maxUses: true,
					useCount: true,
				},
			});

			if (link && link.isActive && link.roleGranted === "VIEWER") {
				const notExpired =
					!link.expiresAt || link.expiresAt.getTime() > Date.now();
				const notOverUsed =
					link.maxUses === null || link.useCount < link.maxUses;

				if (notExpired && notOverUsed) {
					return next({
						ctx: {
							db: ctx.db,
							session: undefined,
							participant: {
								participantType: "viewerLink" as const,
								participantId: viewerLinkId,
								projectScope: link.projectId,
							} as Participant,
						},
					});
				}
			}
		}

		throw new TRPCError({ code: "UNAUTHORIZED" });
	});
