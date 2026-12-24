import { destroyItem, saveItem } from "@/lib/secure-items";
import { secureStore } from "@/lib/secure-store";
import type { SecretStore } from "./secrets";

/** The platform keystore (iOS Keychain, Android Keystore) as the databases' secret store. */
export const keystore: SecretStore = {
	get: async (name) => (await secureStore.getItemAsync(name)) ?? null,
	set: (name, value) => saveItem(name, value),
	delete: (name) => destroyItem(name),
};
