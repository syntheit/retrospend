import { serverFlagCache } from "@/features/write/serverFlagCache";
import { serverWealthWrites } from "@/lib/server-info";

// Whether this server takes the account and transfer writes a phone queues
// (features.wealthWrites), kept for the next offline start.
const flag = serverFlagCache("server.wealthWrites", serverWealthWrites);

export const wealthWritesOn = flag.ask;
export const cachedWealthWrites = flag.cached;
