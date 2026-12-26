import { serverFlagCache } from "@/features/write/serverFlagCache";
import { serverAccountEdits, serverWealthWrites } from "@/lib/server-info";

// Whether this server takes the account and transfer writes a phone queues
// (features.wealthWrites), kept for the next offline start.
const flag = serverFlagCache("server.wealthWrites", serverWealthWrites);

export const wealthWritesOn = flag.ask;
export const cachedWealthWrites = flag.cached;

// Whether an account edit may leave out the name and the balance
// (features.accountEdits).
export const accountEdits = serverFlagCache(
	"server.accountEdits",
	serverAccountEdits,
);
