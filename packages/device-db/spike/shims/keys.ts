// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** Device rows are opened before they load, so there is no field key here. */
export const getMasterKeyring = () => undefined;
export const ensureUserKeyringWhenSealing = async () => {};
export class DataKeyError extends Error {}
export const dataKeyringInTransaction = async () => null;
export const getOrCreateDataKeyring = async () => { throw new Error("No data keys on a device"); };
export const findDataKeyring = async () => null, ensureUserKeyring = getOrCreateDataKeyring, evictDataKeyring = () => {};
