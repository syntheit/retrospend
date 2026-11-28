/**
 * Whether this server answers a refused budget write with a stable `reason`
 * (contract 1.19.0: budget_month_closed, budget_over_cap with `availableMinor`,
 * and the rest of refusal-map.ts). Told to apps as features.budgetMoves. A
 * phone books assign, move and cover on the device only when it says true: an
 * older server answers these refusals with `code` alone (bad_request or
 * conflict), which a queued write cannot be parked on. The one owner, beside
 * CATEGORY_WRITES and WEALTH_WRITES.
 */
export const BUDGET_MOVES = true;
