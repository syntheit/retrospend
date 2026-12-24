import { normalizeTimeZone } from "@retrospend/domain/time-zone";
import type { Prisma, PrismaClient } from "~prisma";

/** The zone when a user has none stored and DEFAULT_TIME_ZONE is unset. */
export const FALLBACK_TIME_ZONE = "America/Argentina/Buenos_Aires";

/** Built on first use: a phone runs this file too (packages/device-server), and Hermes has no such list. */
let listed: ReadonlySet<string> | undefined;
function isListed(zone: string): boolean {
	// Without the list, a zone the formatter took (normalizeTimeZone) is good.
	if (typeof Intl.supportedValuesOf !== "function") return true;
	listed ??= new Set(Intl.supportedValuesOf("timeZone"));
	return listed.has(zone);
}

/**
 * `value` as a zone the runtime lists (Intl.supportedValuesOf), in its
 * canonical spelling, or undefined. Aliases resolve first: the list names
 * Buenos Aires "America/Buenos_Aires" while browsers may send
 * "America/Argentina/Buenos_Aires". The list leaves out UTC, so it is
 * allowed by name.
 */
export function supportedTimeZone(value: unknown): string | undefined {
	const zone = normalizeTimeZone(value);
	if (!zone) return undefined;
	const canonical = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
	}).resolvedOptions().timeZone;
	return canonical === "UTC" || isListed(canonical)
		? canonical
		: undefined;
}

export function defaultTimeZone(): string {
	return normalizeTimeZone(process.env.DEFAULT_TIME_ZONE) ?? FALLBACK_TIME_ZONE;
}

/**
 * The one rule for which zone a user's calendar days are read in: the zone
 * of the device making the request (the web client renders days in it, so
 * the server must bucket in it too), else the user's stored zone, else the
 * server default.
 */
export function resolveTimeZone(
	stored: string | null | undefined,
	requestZone?: string,
): string {
	return requestZone ?? supportedTimeZone(stored) ?? defaultTimeZone();
}

type ZoneDb = Pick<PrismaClient | Prisma.TransactionClient, "user">;

/** resolveTimeZone for callers that hold a user id rather than a session. */
export async function userTimeZone(
	db: ZoneDb,
	userId: string | null,
	requestZone?: string,
): Promise<string> {
	if (requestZone || !userId) return resolveTimeZone(null, requestZone);
	const row = await (db as PrismaClient).user.findUnique({
		where: { id: userId },
		select: { timeZone: true },
	});
	return resolveTimeZone(row?.timeZone);
}

/**
 * `input` with its `timeZone` resolved (userTimeZone): the one place a money
 * write that dates by the user's day turns "no zone given" into the user's
 * saved zone, never the server process's.
 */
export async function withUserZone<T extends { readonly timeZone?: string }>(
	db: ZoneDb,
	userId: string,
	input: T,
): Promise<T & { readonly timeZone: string }> {
	return { ...input, timeZone: await userTimeZone(db, userId, input.timeZone) };
}

/**
 * The first signed-in browser request stores its zone when the user has
 * none yet. The WHERE keeps a zone the user picked meanwhile.
 */
export async function claimTimeZone(
	db: ZoneDb,
	userId: string,
	stored: string | null | undefined,
	requestZone: string | undefined,
): Promise<void> {
	if (stored != null) return;
	const zone = supportedTimeZone(requestZone);
	if (!zone) return;
	await (db as PrismaClient).user.updateMany({
		where: { id: userId, timeZone: null },
		data: { timeZone: zone },
	});
}
