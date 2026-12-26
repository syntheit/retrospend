// The one owner of the native cover (modules/app-cover), which keeps the app out
// of the picture the system stores for the app switcher. Whoever shows something
// that must not be in it holds the cover, and lets go of its own hold only: a
// sheet that closes never uncovers another one, or a protected account.
import { AppState, Platform, processColor } from "react-native";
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

/** What was opened may only be on its way: some calls answer as they start it. */
const STARTS_MS = 1000;

/** Resolves once the app is in front again. */
async function inFront(): Promise<void> {
	await new Promise((done) => setTimeout(done, STARTS_MS));
	if (AppState.currentState === "active") return;
	await new Promise<void>((done) => {
		const listener = AppState.addEventListener("change", (state) => {
			if (state !== "active") return;
			listener.remove();
			done();
		});
	});
}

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
 * Three things take the paint off, each by itself: our activity is resumed, it
 * gets the focus back, and here, at once when the call failed and else a second
 * after its answer, when the app is in front.
 */
export async function behindAnother<T>(open: () => Promise<T>): Promise<T> {
	const color = [...holds].at(-1)?.color;
	if (Platform.OS !== "android" || color === undefined) return open();
	const letGo = holdCover(color, true);
	opened++;
	const end = () => {
		opened--;
		// Another one may have started right after this one, with paint of its own.
		if (opened === 0) AppCover?.unveil?.();
		letGo();
	};
	try {
		await AppCover?.veil?.(Number(processColor(color)));
		const answer = await open();
		void inFront().then(end);
		return answer;
	} catch (error) {
		end();
		throw error;
	}
}
