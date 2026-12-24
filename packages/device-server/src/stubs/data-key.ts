import { neverFunction } from "./never";

/** Asked before every category write; there is no key to make. */
export const ensureUserKeyringWhenSealing = async (): Promise<void> => {};
export const DataKeyError = neverFunction("DataKeyError");
export const dataKeyringInTransaction = neverFunction(
	"dataKeyringInTransaction",
);
export const getOrCreateDataKeyring = neverFunction("getOrCreateDataKeyring");
