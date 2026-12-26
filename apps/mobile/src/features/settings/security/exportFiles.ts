import { Directory, File, Paths } from "expo-file-system";

// Exported files, pictures of a screen and picked pictures are personal data,
// so the phone keeps none of them: each one lives in the cache only until the
// share sheet closes or it is sent, and both folders are swept at launch, when
// a session ends, when an account leaves (auth/outside.ts) and when protection
// comes on, in case the app stopped in between.

const FOLDER = "exports";
/**
 * Where expo-image-picker writes, on both systems: the picture it answers, and
 * on Android the crop it was made from, which it names to nobody.
 */
const PICKER_FOLDER = "ImagePicker";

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
	file.move(exportFile(file.name));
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

/** The files only: a crop on screen writes into the folder when it is done. */
function sweepPicked(): void {
	try {
		const dir = new Directory(Paths.cache, PICKER_FOLDER);
		if (dir.exists) for (const left of dir.list()) removeFile(left);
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

/** Shares the file, then deletes it once the share sheet has closed. */
export async function shareThenDelete(
	file: File,
	share: (file: File) => Promise<void>,
): Promise<void> {
	try {
		await share(file);
	} finally {
		removeFile(file);
	}
}
