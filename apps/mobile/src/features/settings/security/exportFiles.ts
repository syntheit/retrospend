import { Directory, File, Paths } from "expo-file-system";

// Exported files and pictures of a screen are personal data, so the phone
// keeps none of them: each one lives in this cache folder only until the share
// sheet closes or the report is sent, and the folder is swept at launch, at
// sign-out and when protection comes on, in case the app stopped in between.

const FOLDER = "exports";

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
export function removeFile(file: File): void {
	try {
		if (file.exists) file.delete();
	} catch {
		// The next sweep removes it.
	}
}

/** Removes the export folder and everything in it. Never throws. */
export function sweepExports(): void {
	try {
		const dir = exportsDir();
		if (dir.exists) dir.delete();
	} catch {
		// Nothing to do: the system clears the cache folder too.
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
