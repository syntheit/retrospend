// What an outbox entry keeps in its payload beyond the request body, for the
// Sync issues row and the queue (an account's name, a title, a book's currency,
// the entry a rebooked one replaces), is never sent. The one owner of the
// strip: the phone's sender and the budget wire both call it.

/** The payload as an object without `keys`; an empty object when it is none. */
export function payloadWithout(
	payload: unknown,
	keys: readonly string[],
): Record<string, unknown> {
	const body = { ...((payload ?? {}) as Record<string, unknown>) };
	for (const key of keys) delete body[key];
	return body;
}
