// Where an iPhone keeps the name it counts its uploads under a second time: out
// of its backups (modules/this-phone). An iPhone that is put back to an encrypted
// backup of its own gets the account's files and keys back as they were, and does
// not know what it sent since; the name that is not there tells it
// (device-sync, naming.ts). On Android no backup has the stores
// (test/app-config.test.ts), so there is nothing to tell.
import type { Host } from "@retrospend/device-sync/types";
import { Platform } from "react-native";
import { atMost } from "@/auth/atMost";
import { sha256Hex } from "@/lib/origin-key";
import { ThisPhone, type ThisPhoneFiles } from "../../modules/this-phone";

/** How long an account that leaves waits for its name to go. */
const CLEAR_WAIT_MS = 3000;

/** An iPhone without the module can't tell whether its stores are old: it reads, and sends nothing. */
function files(): ThisPhoneFiles {
	if (!ThisPhone) throw new Error("This build keeps nothing out of a backup");
	return ThisPhone;
}

/** `scope`: the account's (data/scope.ts). */
export function uploadNameOf(scope: string): Host["name"] {
	if (Platform.OS !== "ios") return undefined;
	const file = `uploads-${sha256Hex(scope).slice(0, 32)}`;
	return {
		get: async () => files().get(file),
		set: async (name) => files().set(file, name),
	};
}

/** The account leaves the phone; when it signs in again it counts under a new name. Never fails: one that stays says what the account's store says, or costs a name. */
export const forgetUploadNames = (): Promise<void> =>
	atMost(CLEAR_WAIT_MS, ThisPhone?.clear() ?? Promise.resolve());
