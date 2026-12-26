import {
	callOn,
	clientOver,
	type RetrospendClient,
} from "@retrospend/api-client";

/** One write as it left the phone, with its key. */
export interface SentWrite {
	path: readonly string[];
	input: unknown;
	key: string;
}

/** The client a write is given: `note` hears what is sent under a key. */
export function notingClient(
	api: RetrospendClient,
	note: (sent: SentWrite) => void,
): RetrospendClient {
	const call = callOn(api);
	return clientOver((path, input, options) => {
		const key = options.context.idempotencyKey;
		if (key) note({ path, input, key });
		return call(path, input, options);
	});
}

const codeOf = (error: unknown) =>
	(error as { code?: unknown } | null)?.code ?? null;

/** Another write is stored under this key already: an earlier try got through. */
export const isKeyReused = (error: unknown): boolean =>
	codeOf(error) === "idempotency_key_reused";

/**
 * What the server answered to a write, without sending it again; null when it
 * has none under that key. Throws while nobody can tell, as when it is still
 * being written. A server too old to know the question takes it for the same
 * write sent again, which the key keeps to one.
 */
export async function storedAnswer(
	api: RetrospendClient,
	{ path, input, key }: SentWrite,
	signal: AbortSignal,
): Promise<{ answer: unknown } | null> {
	const context = { idempotencyKey: key, replayOnly: true as const };
	try {
		return { answer: await callOn(api)(path, input, { context, signal }) };
	} catch (error) {
		if (isKeyReused(error) || codeOf(error) === "idempotency_key_unknown")
			return null;
		throw error;
	}
}
