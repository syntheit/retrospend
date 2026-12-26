import { requireOptionalNativeModule } from "expo";

/** Null on Android and in tests. */
export const UrlCache = requireOptionalNativeModule<{
	/** Removes what the system kept of the app's requests (iOS). */
	empty(): Promise<void>;
}>("RetrospendUrlCache");
