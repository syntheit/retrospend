import { serverFlagCache } from "@/features/write/serverFlagCache";
import { serverBudgetMoves } from "@/lib/server-info";

// Whether this server takes the budget movements a phone queues
// (features.budgetMoves), kept for the next offline start.
const flag = serverFlagCache("server.budgetMoves", serverBudgetMoves);

export const budgetMovesOn = flag.ask;
export const cachedBudgetMoves = flag.cached;
