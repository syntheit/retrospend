import { requireOptionalNativeModule } from "expo";

interface AppCoverNative {
	/**
	 * Keeps the app's screens out of the picture the system keeps of it for the
	 * app switcher, until it is called with null. `color`: what the picture
	 * shows instead (iOS; Android shows its own blank).
	 */
	set(color: string | null): void;
}

/** Null in tests. */
export const AppCover =
	requireOptionalNativeModule<AppCoverNative>("RetrospendAppCover");
