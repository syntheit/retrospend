import type { RetrospendClient } from "@retrospend/api-client";
import { isCategoryEntry } from "@retrospend/api-client/category-wire";
import { isWealthEntry } from "@retrospend/api-client/wealth-wire";
import type { OutboxEntry } from "@/data/outbox";
import type { SendResult } from "@/data/sync";
import { serverCategoryWrites, serverWealthWrites } from "@/lib/server-info";
import { classify, PARKED_SERVER_OFF, SEND_TIMEOUT_MS } from "./send";

// Whether the server may be sent an entry now. A category or Wealth entry is
// queued under a server flag (features.categoryWrites, features.wealthWrites)
// asked at queue time; the server can lose it before the send (a rollback to a
// release without the contract it needs), and then the same request would
// create a row under a server-made id, overwrite with no version check or
// answer 404 to everything chained after it. So the sender asks again, before
// each entry of those kinds, and this is the one place that says what an entry
// needs and what happens when it is not there.

type Features = { features: Record<string, boolean | undefined> };

/**
 * What the server must say for `entry` to be sent, or null when the entry
 * needs nothing (an expense, an income, a template, a transfer create: their
 * routes have always existed). A table keyed by what the wire sends, so a
 * kind added to `dispatchCategory` or `dispatchWealth` is covered by their own
 * `is...Entry` tests, never a list here.
 */
export function serverFlagFor(
	entry: Pick<OutboxEntry, "entity" | "kind">,
): ((info: Features) => boolean) | null {
	if (isCategoryEntry(entry)) return serverCategoryWrites;
	if (isWealthEntry(entry)) return serverWealthWrites;
	return null;
}

/**
 * The sender's gate for one flush: null lets the entry go; otherwise the
 * entry's result, never sent.
 * - The server says the flag is off: parked (`PARKED_SERVER_OFF`), with what
 *   waits for it. Try again asks again.
 * - The server cannot be read, or its answer has no features: fail closed,
 *   classified like a failed send (no answer: retry later; a 5xx: retry, then
 *   parked), never read from the cache.
 * The server's answer is asked once per flush and shared by its entries.
 */
export function serverGate(
	api: Pick<RetrospendClient, "platform">,
): (entry: OutboxEntry) => Promise<SendResult | null> {
	let info: Promise<Features> | undefined;
	const read = (): Promise<Features> => {
		const timeout = new AbortController();
		const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS);
		return api.platform
			.serverInfo(undefined, { signal: timeout.signal })
			.finally(() => clearTimeout(timer));
	};
	return async (entry) => {
		const takes = serverFlagFor(entry);
		if (!takes) return null;
		try {
			info ??= read();
			return takes(await info)
				? null
				: { status: "conflict", reason: PARKED_SERVER_OFF };
		} catch (error) {
			info = undefined;
			return classify(error, entry.serverErrors, entry);
		}
	};
}
