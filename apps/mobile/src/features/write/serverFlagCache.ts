import type { RetrospendClient } from "@retrospend/api-client";
import type { ReadCache } from "@/data/cache";
import { withTimeout } from "@/features/recurring/deviceSettle";

// The server's word on a family of writes a phone queues (a `features.*`
// flag), kept in the account's read cache so a phone that is offline reads
// what the server said last; with neither, it is off and the write goes online
// as it always did (fail closed). The one owner: each family names its cache
// entry and the contract's own test of the flag (`serverWealthWrites`, ...).

type Features = { features: Record<string, boolean | undefined> };

export interface ServerFlagCache {
	/** Asks the server, and keeps its answer; offline, the last answer, and off when there was none. */
	ask(
		api: Pick<RetrospendClient, "platform">,
		cache: Pick<ReadCache, "read" | "write">,
	): Promise<boolean>;
	/**
	 * What the server said last, with no request: a sheet that opens offline
	 * decides at once instead of waiting on a server it cannot reach. Off when
	 * it never said.
	 */
	cached(cache: Pick<ReadCache, "read">): Promise<boolean>;
}

const SCHEMA = 1;

export function serverFlagCache(
	name: string,
	takes: (info: Features) => boolean,
): ServerFlagCache {
	const cached = async (cache: Pick<ReadCache, "read">) => {
		try {
			return (await cache.read<boolean>(name, SCHEMA))?.data === true;
		} catch {
			return false;
		}
	};
	return {
		cached,
		ask: async (api, cache) => {
			try {
				const info = await withTimeout((options) =>
					api.platform.serverInfo(undefined, options),
				);
				const on = takes(info);
				await cache.write(name, SCHEMA, on).catch(() => undefined);
				return on;
			} catch {
				return cached(cache);
			}
		},
	};
}
