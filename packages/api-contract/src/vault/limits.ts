// What one POST /vault/writes may hold, and what an account may hold in all. The
// server checks both (services/vault validate.ts and room.ts), a device plans its
// uploads by the first, and a conflict may name every write. Apart from the
// routes, so common/errors.ts can read it.

/**
 * Most writes in one POST. An action is stored whole or not at all, and one can
 * touch thousands of rows (a category merge), so this is far above what a usual
 * upload holds.
 */
export const VAULT_MAX_WRITES = 10_000;

/** Most ciphertext in one POST, in bytes, before base64url. */
export const VAULT_MAX_BATCH_BYTES = 24 * 1024 * 1024;

/**
 * Most records an account may hold, deleted ones included: a tombstone stays, so
 * that every device hears of it. The largest real account had 4,300 rows in
 * December 2026.
 */
export const VAULT_MAX_RECORDS = 100_000;

/** Most ciphertext an account may hold, in bytes. A sealed row is about 870 bytes on average. */
export const VAULT_MAX_BYTES = 96 * 1024 * 1024;

/**
 * Most rows that may wait on the server for a turn-off, and their bytes as they
 * are stored. Whatever a vault holds has to fit, or its account could never
 * leave: a row is never longer than its sealed record, and sealing it at rest
 * makes it a third longer (base64).
 */
export const STAGED_MAX_ROWS = VAULT_MAX_RECORDS;
export const STAGED_MAX_BYTES = Math.ceil((VAULT_MAX_BYTES * 4) / 3);
