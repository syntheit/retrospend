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
 * Most ciphertext an account may hold, in bytes: about 115,000 rows, at 870 bytes
 * on average. The largest real account had 4,300 in December 2026. This is the
 * limit a person can meet, and deleting makes room under it: what stays of a
 * deleted row is a short record.
 */
export const VAULT_MAX_BYTES = 96 * 1024 * 1024;

/**
 * Most records an account may hold, whatever is in them. A deletion is a record
 * too, sealed like any other, so that every device hears of it and the server
 * cannot make one up: the server cannot count them apart. So this is as many as
 * fit in the bytes when nearly all of them are deletions.
 */
export const VAULT_MAX_RECORDS = 400_000;

/**
 * Most rows that may wait on the server for a turn-off, and their bytes as they
 * are stored. Whatever a vault holds has to fit, or its account could never
 * leave: a row is never longer than its sealed record, and sealing it at rest
 * makes it a third longer (base64).
 */
export const STAGED_MAX_ROWS = VAULT_MAX_RECORDS;
export const STAGED_MAX_BYTES = Math.ceil((VAULT_MAX_BYTES * 4) / 3);
