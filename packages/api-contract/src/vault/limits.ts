// What one POST /vault/writes may hold. The server checks it (services/vault
// validate.ts), a device plans its uploads by it, and a conflict may name every
// write. Apart from the routes, so common/errors.ts can read it.

/**
 * Most writes in one POST. An action is stored whole or not at all, and one can
 * touch thousands of rows (a category merge), so this is far above what a usual
 * upload holds.
 */
export const VAULT_MAX_WRITES = 10_000;

/** Most ciphertext in one POST, in bytes, before base64url. */
export const VAULT_MAX_BATCH_BYTES = 24 * 1024 * 1024;
