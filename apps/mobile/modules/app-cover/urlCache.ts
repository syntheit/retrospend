import { requireOptionalNativeModule } from "expo";

/** Null in tests. */
export const UrlCache = requireOptionalNativeModule<{
	/** Removes what is kept of the app's requests (iOS) and of the pictures it showed (both). Fails when something is left, or cannot be asked for yet. */
	empty(): Promise<void>;
}>("RetrospendUrlCache");
