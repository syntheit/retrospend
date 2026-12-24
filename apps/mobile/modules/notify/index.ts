import { requireOptionalNativeModule } from "expo";

interface RetrospendNotifyNative {
	ensureChannels(
		channels: { id: string; name: string; description: string }[],
	): void;
	enabled(): boolean;
	/** This run of the app's process: every JS context in it reads the same. */
	processId(): number;
	post(notification: Record<string, string>): void;
}

/** The Android module; null on iOS and in tests. */
export const RetrospendNotify =
	requireOptionalNativeModule<RetrospendNotifyNative>("RetrospendNotify");
