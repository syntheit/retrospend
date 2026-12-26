import type { KeyAnswer } from "@retrospend/api-client/key-answer";
import type { ProblemCode } from "@retrospend/api-contract/errors";
import { TRPCError } from "@trpc/server";
import type { db as globalDb } from "~/server/db";
import {
	findIdempotentRequest,
	hashRequest,
	INVALID_KEY_MESSAGE,
	once,
} from "~/server/services/api-v1/idempotency.service";

/**
 * A web mutation sent under an `Idempotency-Key` (lib/use-sent-write.ts): it
 * runs at most once, whatever the procedure, by the same rows as API v1. Unlike
 * v1 only the fact that it ran is kept: tRPC answers hold names, and the web
 * keeps the words of a press itself. So a second send of the very same write is
 * told that it ran, and never gets the answer again.
 */

const REFUSED = {
	idempotency_key_reused: [
		"UNPROCESSABLE_CONTENT",
		"Another request ran under this key",
	],
	idempotency_in_progress: ["CONFLICT", "This request is still running"],
	idempotency_replay_unavailable: ["CONFLICT", "This request ran already"],
} as const satisfies Partial<
	Record<ProblemCode, readonly [TRPCError["code"], string]>
>;

/** A keyed write that did not run. The web reads `problem` (error-formatter.ts), the code v1 has for it. */
export class KeyedWriteError extends TRPCError {
	constructor(readonly problem: keyof typeof REFUSED) {
		const [code, message] = REFUSED[problem];
		super({ code, message });
	}
}

/** A key where it would be ignored or burnt: the caller believes that it is safe, and it is not. */
export class KeyRefusedError extends TRPCError {
	readonly problem = "bad_request" satisfies ProblemCode;
	constructor(message: string) {
		super({ code: "BAD_REQUEST", message });
	}
}

/** Whether a procedure is a dry run, by its name; completeness.test.ts holds every preview twin of v1 to it. */
export const isDryRun = (path: string): boolean =>
	/(^|\.)preview|Preview$/.test(path);

interface Asked {
	db: typeof globalDb;
	userId: string;
	key: string;
	path: string;
	input: unknown;
}

/** The path is in the fingerprint: another procedure, or a v1 route, is another request. */
const requestOf = async ({ userId, key, path, input }: Asked) => ({
	userId,
	key,
	requestHash: await hashRequest("TRPC", path, input),
});

type End = { ok: true } | { ok: false; error: TRPCError };

/** The middleware step of `protectedProcedure` for a request that carries a key. */
export async function runKeyed<R extends End>(
	write: Asked & { type: string },
	next: () => Promise<R>,
): Promise<R> {
	if (write.type !== "mutation" || isDryRun(write.path))
		throw new KeyRefusedError("Only a write takes an Idempotency-Key");
	let ran: R | undefined;
	try {
		const end = await once(write.db, await requestOf(write), {}, async () => {
			ran = await next();
			// tRPC hands a refusal on as a value, and `once` frees the key on a throw.
			if (!ran.ok) throw ran.error;
			return { result: ran, status: 200, body: undefined };
		});
		switch (end.kind) {
			case "ran":
				return end.result;
			case "invalid_key":
				throw new KeyRefusedError(INVALID_KEY_MESSAGE);
			case "reused":
				throw new KeyedWriteError("idempotency_key_reused");
			case "in_progress":
				throw new KeyedWriteError("idempotency_in_progress");
			default:
				throw new KeyedWriteError("idempotency_replay_unavailable");
		}
	} catch (error) {
		if (!ran) throw error;
		// It is stored: the person hears so. The key stays in progress, so it
		// cannot run again.
		if (ran.ok)
			console.error(
				`[trpc] ${write.path} ran, but its key was not completed: ${error instanceof Error ? error.name : typeof error}`,
			);
		return ran;
	}
}

const ANSWERS = {
	unknown: "unknown",
	reused: "reused",
	in_progress: "running",
	replay_unavailable: "unkept",
	replay: "unkept",
} as const satisfies Record<
	Awaited<ReturnType<typeof findIdempotentRequest>>["kind"],
	KeyAnswer["is"]
>;

/** What became of a keyed write. It takes no function to run, so it can never write. */
export async function askWrite(write: Asked) {
	const { kind } = await findIdempotentRequest(
		write.db,
		await requestOf(write),
	);
	return { is: ANSWERS[kind] };
}
