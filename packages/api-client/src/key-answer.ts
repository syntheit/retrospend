import type { ProblemCode } from "@retrospend/api-contract";
import type { RouteCall } from "./index";

/** One write as it was sent, with its idempotency key. */
export interface KeyedWrite {
	path: readonly string[];
	input: unknown;
	key: string;
}

/** What the server says of a write by its key. */
export type KeyAnswer =
	/** It ran, and this was the answer. */
	| { is: "stored"; answer: unknown }
	/** It ran, and the server kept no answer: too big, or it held a secret. */
	| { is: "unkept" }
	/** It is still being written. */
	| { is: "running" }
	/** Another request ran under this key, so this one never did. */
	| { is: "reused" }
	/** Nothing ran under it: it never arrived, is still on its way, or is more than a day old. */
	| { is: "unknown" };

const BY_CODE: Partial<Record<string, Exclude<KeyAnswer, { is: "stored" }>>> = {
	idempotency_replay_unavailable: { is: "unkept" },
	idempotency_in_progress: { is: "running" },
	idempotency_key_reused: { is: "reused" },
	idempotency_key_unknown: { is: "unknown" },
} satisfies Partial<Record<ProblemCode, KeyAnswer>>;

/**
 * What a failed call says of its key; null when it is about anything else, which
 * says nothing of the write. API v1 has the code on the error, the web's tRPC in
 * `data.problem`.
 */
export function keyAnswerOf(error: unknown) {
	const { code, data } = (error ?? {}) as {
		code?: unknown;
		data?: { problem?: unknown } | null;
	};
	return BY_CODE[String(data?.problem ?? code)] ?? null;
}

/**
 * The one way to ask what became of a write whose answer was lost: it runs
 * nothing (`replayOnly`). Rejects when nobody can tell. The question is the
 * write itself, word for word: with another input the key is `reused`.
 */
export async function askByKey(
	call: RouteCall,
	{ path, input, key }: KeyedWrite,
	signal?: AbortSignal,
): Promise<KeyAnswer> {
	const context = { idempotencyKey: key, replayOnly: true as const };
	try {
		const answer = await call(path, input, {
			context,
			...(signal && { signal }),
		});
		return { is: "stored", answer };
	} catch (error) {
		const answer = keyAnswerOf(error);
		if (!answer) throw error;
		return answer;
	}
}
