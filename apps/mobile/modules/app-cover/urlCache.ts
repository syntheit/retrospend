import { requireOptionalNativeModule } from "expo";

/** Null in tests. */
export const UrlCache = requireOptionalNativeModule<{
	/** Removes what is kept of the app's requests (iOS) and of the pictures it showed (both). Fails when there is nothing to ask yet. */
	empty(): Promise<void>;
}>("RetrospendUrlCache");
