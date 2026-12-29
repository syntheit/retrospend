import { requireOptionalNativeModule } from "expo";

/** Small texts by name, in a folder that no backup of the phone has. */
export interface ThisPhoneFiles {
	/** Null when there is none. */
	get(name: string): Promise<string | null>;
	set(name: string, text: string): Promise<void>;
	/** Removes all of them. */
	clear(): Promise<void>;
}

/** The iOS module. Null on Android, whose backups have none of the app's stores in the first place (app.config.ts, expo-secure-store). */
export const ThisPhone = requireOptionalNativeModule<ThisPhoneFiles>(
	"RetrospendThisPhone",
);
