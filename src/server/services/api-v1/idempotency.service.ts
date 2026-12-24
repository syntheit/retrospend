import { createHash } from "node:crypto";
import { IDEMPOTENCY_TTL_MS } from "@retrospend/api-contract/common";
import { db, type db as globalDb } from "~/server/db";
import { keyedHash } from "~/server/lib/keyed-hash";
import { keptUndoFiles } from "~/server/services/entry/undo-stash";
import { deleteFile } from "~/server/storage";
import { Prisma } from "~prisma";

/** A user-scoped client (createUserScopedDb): RLS keeps keys per user. */
type UserDb = typeof globalDb;

/**
 * Largest response kept for replay (serialized JSON). A bigger one keeps
 * only the fact that the key was used, so a replay is
 * `idempotency_replay_unavailable` rather than an unbounded row.
 */
export const MAX_STORED_RESPONSE_BYTES = 64 * 1024;

const PRUNE_PROBABILITY = 0.01;

/** What a key's row says about a request that carries it. */
type Stored =
	| { kind: "replay"; status: number; body: unknown }
	| { kind: "reused" }
	| { kind: "in_progress" }
	| { kind: "replay_unavailable" };
export type IdempotencyStart = { kind: "started"; id: string } | Stored;

interface IdempotentRequest {
	userId: string;
	key: string;
	requestHash: string;
	now?: Date;
}

/** JSON with sorted object keys, so equal bodies hash equally. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.keys(value as Record<string, unknown>)
			.sort()
			.filter((k) => (value as Record<string, unknown>)[k] !== undefined)
			.map(
				(k) =>
					`${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
			);
		return `{${entries.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/**
 * Replaces every Blob or File, at any depth, with its name, type, size and
 * a hash of its bytes, and every Date with its ISO string. JSON sees a File
 * as `{}`, so without this two uploads with one key would look equal and
 * the second would replay the first response.
 */
async function describeFiles(value: unknown): Promise<unknown> {
	if (value instanceof Blob) {
		const bytes = new Uint8Array(await value.arrayBuffer());
		return {
			name: value instanceof File ? value.name : null,
			type: value.type,
			size: value.size,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		};
	}
	// JSON would also see a Date as `{}`.
	if (value instanceof Date) return value.toISOString();
	if (Array.isArray(value)) return Promise.all(value.map(describeFiles));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) out[k] = await describeFiles(v);
		return out;
	}
	return value;
}

/**
 * Fields that hold a secret the person typed (currentPassword, password) or the
 * sign-in secret derived from it (authKey) or a one-time code (totpCode, E2EE K1). Wraps and public keys are
 * ciphertext and public values, so they stay in the keyed fingerprint.
 */
const SECRET_FIELD = /password|authkey|totp/i;

/** Stands in for a secret in a fingerprint. */
export const REDACTED = "[redacted]";

/**
 * The input with every secret field, at any depth, replaced by a marker, so
 * the stored fingerprint never depends on a password. The key still binds
 * to the rest of the body and to which fields were sent.
 */
export function redactSecrets(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(redactSecrets);
	// Only plain objects: a File or a Date is described later as it is.
	const proto =
		value && typeof value === "object"
			? Object.getPrototypeOf(value)
			: undefined;
	if (proto === Object.prototype || proto === null) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as object))
			out[k] =
				SECRET_FIELD.test(k) && v !== undefined ? REDACTED : redactSecrets(v);
		return out;
	}
	return value;
}

/** Fingerprint of a request: the same key must come with the same request. */
export async function hashRequest(
	method: string,
	path: string,
	input: unknown,
): Promise<string> {
	const canonical = canonicalJson(await describeFiles(redactSecrets(input)));
	// Keyed because inputs can hold secrets: a plain sha256 of a short password
	// stored in the database could be brute-forced offline.
	return keyedHash(
		"idempotencyFingerprint",
		`${method.toUpperCase()} ${path}\n${canonical}`,
	);
}

function isUniqueViolation(error: unknown): boolean {
	return (
		error instanceof Prisma.PrismaClientKnownRequestError &&
		error.code === "P2002"
	);
}

/**
 * Claims `key` for this user, or explains why the request must not run.
 * The insert is the lock: of two concurrent requests with one key, exactly
 * one creates the row and runs; the other sees it in progress or replays
 * it. An expired row is removed and the key claimed again.
 */
export async function startIdempotentRequest(
	userDb: UserDb,
	input: IdempotentRequest,
	attempt = 0,
): Promise<IdempotencyStart> {
	const now = input.now ?? new Date();
	if (attempt === 0 && Math.random() < PRUNE_PROBABILITY) {
		await pruneExpiredKeys(now).catch(() => undefined);
	}
	try {
		const row = await userDb.idempotencyKey.create({
			data: {
				userId: input.userId,
				key: input.key,
				requestHash: input.requestHash,
				expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
			},
			select: { id: true },
		});
		return { kind: "started", id: row.id };
	} catch (error) {
		if (!isUniqueViolation(error)) throw error;
	}

	const existing = await rowOf(userDb, input);
	if (!existing || existing.expiresAt <= now) {
		if (attempt > 0) return { kind: "in_progress" };
		if (existing) {
			await userDb.idempotencyKey.deleteMany({
				where: { id: existing.id, expiresAt: { lte: now } },
			});
		}
		return startIdempotentRequest(userDb, input, attempt + 1);
	}
	return storedIn(existing, input);
}

const rowOf = (userDb: UserDb, { userId, key }: IdempotentRequest) =>
	userDb.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });

/** What became of a request with this key, without claiming the key. */
export async function findIdempotentRequest(
	userDb: UserDb,
	input: IdempotentRequest,
): Promise<Stored | { kind: "unknown" }> {
	const existing = await rowOf(userDb, input);
	return existing && existing.expiresAt > (input.now ?? new Date())
		? storedIn(existing, input)
		: { kind: "unknown" };
}

function storedIn(
	existing: NonNullable<Awaited<ReturnType<typeof rowOf>>>,
	input: IdempotentRequest,
): Stored {
	if (existing.requestHash !== input.requestHash) return { kind: "reused" };
	if (!existing.completedAt || existing.status === null)
		return { kind: "in_progress" };
	if (existing.responseBody === null) return { kind: "replay_unavailable" };
	return {
		kind: "replay",
		status: existing.status,
		body: existing.responseBody,
	};
}

/**
 * Stores the first response. `body` undefined keeps only the fact that the
 * key was used (the response held a secret shown once).
 */
export async function completeIdempotentRequest(
	userDb: UserDb,
	id: string,
	status: number,
	body: unknown,
) {
	const json = body === undefined ? undefined : JSON.stringify(body);
	const keep =
		json !== undefined &&
		Buffer.byteLength(json, "utf8") <= MAX_STORED_RESPONSE_BYTES;
	// An update by id: the body is sealed under this row's id, which a bulk
	// write cannot name. Deleting the account removes its own key row (and its
	// keys, so the seal fails first), and the delete has committed by now, so
	// a missing row is not an error.
	try {
		await userDb.idempotencyKey.update({
			where: { id },
			data: {
				completedAt: new Date(),
				status,
				responseBody:
					keep && json !== undefined
						? (JSON.parse(json) as Prisma.InputJsonValue)
						: Prisma.DbNull,
			},
			select: { id: true },
		});
	} catch (error) {
		if ((await userDb.idempotencyKey.count({ where: { id } })) > 0) throw error;
	}
}

/**
 * Deletes every user's expired keys through the owner connection (RLS would
 * limit the user-scoped client to the caller's rows, and a user who stops
 * writing would keep theirs forever). Runs now and then from
 * startIdempotentRequest; expired rows hold nothing anyone can replay.
 */
export async function pruneExpiredKeys(now: Date = new Date()) {
	// A deleted account's uploaded picture was kept for its undo; once the
	// stash expires nothing can bring the account back, so the file goes too.
	for (const path of await keptUndoFiles(db, { expiresAt: { lt: now } }))
		await deleteFile(path).catch(() => {});
	const { count } = await db.idempotencyKey.deleteMany({
		where: { expiresAt: { lt: now } },
	});
	return count;
}

/** Frees the key after a failed request so the client can retry it. */
export async function releaseIdempotentRequest(userDb: UserDb, id: string) {
	await userDb.idempotencyKey.deleteMany({ where: { id } });
}
