import {
	callOn,
	clientOver,
	type RetrospendClient,
} from "@retrospend/api-client";
import {
	askByKey,
	type KeyedWrite,
	keyAnswerOf,
} from "@retrospend/api-client/key-answer";

/** The client a write is given: `note` hears what is sent under a key. */
export function notingClient(
	api: RetrospendClient,
	note: (sent: KeyedWrite) => void,
): RetrospendClient {
	const call = callOn(api);
	return clientOver((path, input, options) => {
		const key = options.context.idempotencyKey;
		if (key) note({ path, input, key });
		return call(path, input, options);
	});
}

/** The pause before a write the server is still busy with is asked about again. */
const STILL_WRITING_MS = 1_000;

/** Of a write that is stored while the server kept no answer: nothing to show of it, and no Undo. */
export const UNKEPT = "unkept";
export type Unkept = typeof UNKEPT;

/** Whether a refused write says that one is stored under its key already: an earlier try got through. */
export function isKeyUsed(error: unknown): boolean {
	const said = keyAnswerOf(error)?.is;
	return said === "reused" || said === "unkept";
}

/**
 * What the server answered to a write, without sending it again; null when it
 * has none under that key. One that is still being written is asked about until
 * `signal` gives up. Throws while nobody can tell.
 */
export async function storedAnswer(
	api: RetrospendClient,
	sent: KeyedWrite,
	signal: AbortSignal,
): Promise<{ answer: unknown } | null> {
	for (;;) {
		const said = await askByKey(callOn(api), sent, signal);
		if (said.is === "stored") return said;
		if (said.is === "unkept") return { answer: UNKEPT };
		if (said.is !== "running") return null;
		if (signal.aborted) throw new Error("It is still being written");
		await new Promise((done) => setTimeout(done, STILL_WRITING_MS));
	}
}
