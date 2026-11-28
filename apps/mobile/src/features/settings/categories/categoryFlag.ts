import type { RetrospendClient } from "@retrospend/api-client";
import type { ReadCache } from "@/data/cache";
import { withTimeout } from "@/features/recurring/deviceSettle";
import { serverCategoryWrites } from "@/lib/server-info";

// Whether this server takes the category writes a phone queues
// (features.categoryWrites). The answer is kept in the account's read cache,
// so a phone that is offline reads what the server said last; with neither,
// it is off and the write goes online as it always did (fail closed).

const NAME = "server.categoryWrites";
const SCHEMA = 1;

export async function categoryWritesOn(
	api: Pick<RetrospendClient, "platform">,
	cache: Pick<ReadCache, "read" | "write">,
): Promise<boolean> {
	try {
		const info = await withTimeout((options) =>
			api.platform.serverInfo(undefined, options),
		);
		const on = serverCategoryWrites(info);
		await cache.write(NAME, SCHEMA, on).catch(() => undefined);
		return on;
	} catch {
		try {
			return (await cache.read<boolean>(NAME, SCHEMA))?.data === true;
		} catch {
			return false;
		}
	}
}

/**
 * What the server said last, with no request: a sheet that opens offline
 * decides at once instead of waiting on a server it cannot reach. Off when it
 * never said.
 */
export async function cachedCategoryWrites(
	cache: Pick<ReadCache, "read">,
): Promise<boolean> {
	try {
		return (await cache.read<boolean>(NAME, SCHEMA))?.data === true;
	} catch {
		return false;
	}
}
