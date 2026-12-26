// The one owner of the native cover (modules/app-cover), which keeps the app out
// of the picture the system stores for the app switcher. Whoever shows something
// that must not be in it holds the cover, and lets go of its own hold only: a
// sheet that closes never uncovers another one, or a protected account.
import { Platform, processColor } from "react-native";
import { AppCover } from "../../modules/app-cover";

interface Hold {
	color: string;
	/** Without waiting for the app to leave the front (modules/app-cover). */
	atOnce: boolean;
}

const holds = new Set<Hold>();
let shown = "";

function apply(): void {
	const all = [...holds];
	const color = all.at(-1)?.color ?? null;
	const atOnce = all.some((hold) => hold.atOnce);
	const next = JSON.stringify([color, atOnce]);
	if (next === shown) return;
	shown = next;
	AppCover?.set(color, atOnce);
}

/** Covers the app until the answer is called. `atOnce`: a recovery key or a password is on screen. */
export function holdCover(color: string, atOnce: boolean): () => void {
	const mine: Hold = { color, atOnce };
	holds.add(mine);
	apply();
	return () => {
		if (holds.delete(mine)) apply();
	};
}

/** Tells the keyboard not to learn from the field that has the focus. iOS has no such thing to ask. */
export const quietKeyboard = (): void => AppCover?.quietKeyboard?.();

/** Clears the clipboard later, also in the background. iOS lets what is on it expire. */
export const clearClipboardAfter = (ms: number): void =>
	AppCover?.clearClipboardAfter?.(ms);

/** Calls that opened something and are not over. */
let opened = 0;

/**
 * Opens something of the system's over the app: a share sheet, a picker, the
 * camera, a browser, a question about a permission. On Android that is another
 * activity, and the system's picture then has ours behind it, whatever ours asks
 * for. So an app that is covered now is painted over first, and only then is the
 * other one started; without that it is not started at all. An app that is not
 * covered stays as it is.
 *
 * The native side takes the paint off, once it hears that the call is over and
 * sees that the person is back in the app and stays: being on top is not enough,
 * as on the way to recents. Should it never hear of it, it does so by itself.
 */
export async function behindAnother<T>(open: () => Promise<T>): Promise<T> {
	const color = [...holds].at(-1)?.color;
	if (Platform.OS !== "android" || color === undefined) return open();
	const letGo = holdCover(color, true);
	opened++;
	const end = async (failed: boolean) => {
		opened--;
		// Another one may have started right after this one, with paint of its own.
		if (opened === 0) await AppCover?.unveil?.(failed);
		letGo();
	};
	const over = (failed: boolean) => void end(failed).catch(letGo);
	try {
		await AppCover?.veil?.(Number(processColor(color)));
		const answer = await open();
		over(false);
		return answer;
	} catch (error) {
		over(true);
		throw error;
	}
}
