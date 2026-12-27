import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

// Exported files, pictures of a screen and picked pictures are personal data,
// so the phone keeps none of them: each one lives in the cache only until the
// share sheet closes or it is sent, and all of them are swept at launch, when
// a session ends, when an account leaves (auth/outside.ts) and when protection
// comes on, in case the app stopped in between.

const FOLDER = "exports";
/**
 * Where expo-image-picker writes, on both systems: the picture it answers, and
 * on Android the crop it was made from, which it names to nobody.
 */
const PICKER_FOLDER = "ImagePicker";
/**
 * iOS itself puts the original of a photo that is cropped, whole and with its
 * metadata, into the app's tmp folder, one for each pick, and never takes it
 * away. Other things are in there too: React Native's folder, open downloads,
 * SQLite's own files. Only a picture right in tmp named by a UUID is one of
 * these. The one library that would write such a name is expo-font, for an icon
 * font drawn as a picture, which this app does not use.
 */
const IOS_ORIGINAL =
	/^[\dA-F]{8}(-[\dA-F]{4}){3}-[\dA-F]{12}\.(jpe?g|png|hei[cf]|gif|webp|tiff?|bmp|avif|dng|cr[23]|nef|arw|raf|orf|rw2)$/i;

/** How many pictures are being picked, cropped, read or sent right now. */
let picking = 0;

function exportsDir(): Directory {
	return new Directory(Paths.cache, FOLDER);
}

/** A file in the export folder, which is made when missing. */
export function exportFile(name: string): File {
	const dir = exportsDir();
	if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
	return new File(dir, name);
}

/** Moves a temporary file a library made into the folder, and answers its new address. */
export function keepInExports(uri: string): string {
	const file = new File(uri);
	// The form that is done on return: `move` only promises it.
	file.moveSync(exportFile(file.name));
	return file.uri;
}

/** Deletes a file if it is there; a failure leaves it to the next sweep. */
export function removeFile(file: File | Directory): void {
	try {
		if (file.exists) file.delete();
	} catch {
		// The next sweep removes it.
	}
}

/**
 * Removes the export folder and what the picker left. Never throws. A picture
 * in use stays until `whilePicking` is over. `evenInUse` takes it too: where
 * nobody can be picking one, a use that Android cut short may never end.
 */
export function sweepExports({ evenInUse = false } = {}): void {
	try {
		removeFile(exportsDir());
	} catch {
		// Nothing to do: the system clears the cache folder too.
	}
	if (evenInUse || picking === 0) sweepPicked();
}

function sweepPicked(): void {
	removeIn([PICKER_FOLDER], /./);
	// Beside Library/Caches in the app's own folder; expo-file-system has no name for it.
	if (Platform.OS === "ios") removeIn(["..", "..", "tmp"], IOS_ORIGINAL);
}

/** The files only: a crop on screen writes into the folder when it is done. */
function removeIn(fromCache: string[], named: RegExp): void {
	try {
		const dir = new Directory(Paths.cache, ...fromCache);
		if (!dir.exists) return;
		for (const left of dir.list()) if (named.test(left.name)) removeFile(left);
	} catch {
		// The next sweep removes them.
	}
}

/**
 * Every use of the image picker runs in here, from the question to the last use
 * of the picture. However it ends, all the picker wrote is deleted then.
 */
export async function whilePicking<T>(use: () => Promise<T>): Promise<T> {
	picking += 1;
	try {
		return await use();
	} finally {
		picking -= 1;
		if (picking === 0) sweepPicked();
	}
}

/** Shares the file, then deletes it once the share sheet has closed. Answers what `share` did. */
export async function shareThenDelete<T>(
	file: File,
	share: (file: File) => Promise<T>,
): Promise<T> {
	try {
		return await share(file);
	} finally {
		removeFile(file);
	}
}
