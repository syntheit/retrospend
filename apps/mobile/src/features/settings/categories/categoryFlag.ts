import { serverFlagCache } from "@/features/write/serverFlagCache";
import { serverCategoryWrites } from "@/lib/server-info";

// Whether this server takes the category writes a phone queues
// (features.categoryWrites), kept for the next offline start.
const flag = serverFlagCache("server.categoryWrites", serverCategoryWrites);

export const categoryWritesOn = flag.ask;
export const cachedCategoryWrites = flag.cached;
