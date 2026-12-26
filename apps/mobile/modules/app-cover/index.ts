import { requireOptionalNativeModule } from "expo";

interface AppCoverNative {
	/**
	 * Keeps the app's screens out of the picture the system keeps of it for the
	 * app switcher, until it is called with null. `color`: what the picture
	 * shows instead (iOS; Android shows its own blank). `secure`: a recovery key
	 * or a password is on screen.
	 * iOS then covers the app as soon as it stops being active; Android marks
	 * every window of the app secure, which also refuses screenshots.
	 */
	set(color: string | null, secure: boolean): void;
	/**
	 * Android only: paints over every window of the app and resolves once that is
	 * on screen, so another activity can start. Rejects, with nothing over the
	 * app, when it could not.
	 * `color`: from `processColor`.
	 */
	veil?(color: number): Promise<void>;
	/**
	 * Android only: the call that opened the other activity is over; `failed`:
	 * nothing came up. Takes the paint off once the person is back in the app and
	 * stays, and resolves then.
	 */
	unveil?(failed: boolean): Promise<void>;
	/** Android only: tells the keyboard not to learn from the field that has the focus. */
	quietKeyboard?(): void;
	/**
	 * Android only: clears the clipboard after this many milliseconds, also in
	 * the background, unless the app can see that something else was copied since.
	 */
	clearClipboardAfter?(ms: number): void;
}

/** Null in tests. */
export const AppCover =
	requireOptionalNativeModule<AppCoverNative>("RetrospendAppCover");
