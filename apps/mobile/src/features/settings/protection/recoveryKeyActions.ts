import {
	type RecoveryFileLabels,
	recoveryKeyFileName,
	recoveryKeyFileText,
} from "@retrospend/crypto/client";
import * as Clipboard from "expo-clipboard";
import { AppState, Platform } from "react-native";
import { canShareFiles, saveFile } from "@/lib/share";
import { clearClipboardAfter } from "@/protection/app-cover";
import {
	exportFile,
	removeFile,
	shareThenDelete,
} from "../security/exportFiles";

/** How long the key stays on the clipboard. */
export const CLIPBOARD_MS = 60_000;

let wipe: {
	text: string;
	at: number;
	timer: ReturnType<typeof setTimeout>;
} | null = null;

/** Clears the clipboard if it still holds the key, or that cannot be told: a failed read, or an empty one on Android. */
async function clearIfHeld(text: string): Promise<void> {
	let held = true;
	try {
		const read = await Clipboard.getStringAsync();
		// Android answers "" for a clipboard it cannot read, and does not throw.
		// On iOS "" can be a picture the person copied, and the key expires by
		// itself there.
		held = read === text || (read === "" && Platform.OS === "android");
	} catch {
		// Cannot tell what is there: the key must not stay, so clear.
	}
	if (held) await Clipboard.setStringAsync("");
}

function runWipe(): void {
	const pending = wipe;
	if (!pending) return;
	clearTimeout(pending.timer);
	wipe = null;
	clearIfHeld(pending.text).catch(() => undefined);
}

let listening = false;

// A suspended app runs no timers: when it comes back after the minute, the
// key is cleared then, before anything else can paste it.
function listenForReturn(): void {
	if (listening) return;
	listening = true;
	AppState.addEventListener("change", (state) => {
		if (state === "active" && wipe && Date.now() - wipe.at >= CLIPBOARD_MS)
			runWipe();
	});
}

/**
 * Puts the key on the clipboard, marked as a secret, and clears it again after
 * a minute. A second copy restarts the minute. The text is only held here while
 * the clock runs. iOS also keeps it off other devices and removes it itself
 * after the minute. Android shows no preview of it, and a native timer clears it
 * for as long as the system lets the app run in the background; a frozen app
 * clears it when it goes on, and one that was ended does not.
 */
export async function copyRecoveryKey(text: string): Promise<void> {
	await Clipboard.setStringAsync(text, {
		android: { isSensitive: true },
		ios: { localOnly: true, expiresAt: new Date(Date.now() + CLIPBOARD_MS) },
	});
	// Android stops the timer below in the background, where the key would stay.
	clearClipboardAfter(CLIPBOARD_MS);
	listenForReturn();
	if (wipe) clearTimeout(wipe.timer);
	wipe = { text, at: Date.now(), timer: setTimeout(runWipe, CLIPBOARD_MS) };
}

/**
 * Writes the recovery key file (the one text every platform saves) to the
 * cache and lets the person save it: in the share sheet of iOS, or where Android
 * asks. The copy is deleted however that ended. Answers what `saveFile` does,
 * and throws when the phone can do neither.
 */
export async function saveRecoveryKeyFile(
	labels: RecoveryFileLabels,
	/** `made`: when the key was, which names the file. */
	file: { keyText: string; account: string; made: Date },
): Promise<boolean | null> {
	// Built first: a key with a typo throws here and nothing is written.
	const text = recoveryKeyFileText(labels, file);
	if (!(await canShareFiles())) throw new Error("no way to save a file");
	const target = exportFile(recoveryKeyFileName(file.made));
	try {
		target.create({ overwrite: true });
		await target.write(text);
		return await shareThenDelete(target, (f) =>
			saveFile(f, { mimeType: "text/plain", UTI: "public.plain-text" }),
		);
	} catch (error) {
		removeFile(target);
		throw error;
	}
}
