// The one place that hands a text or a file to the system: its share sheet, or
// on Android its "where to save" screen. On Android both go through a module of
// ours (modules/surfaces), as the library's share sheet offers Retrospend itself,
// has no way to save to the phone, and never answers when it was left another way.
import type { File } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Platform, Share } from "react-native";
import { behindAnother } from "@/protection/app-cover";
import { RetrospendSurfaces } from "../../modules/surfaces";

export interface Kind {
	mimeType: string;
	UTI: string;
}

const android = () => (Platform.OS === "android" ? RetrospendSurfaces : null);

/** Whether a file can leave the app at all. */
export const canShareFiles = async (): Promise<boolean> =>
	android()?.share !== undefined || (await Sharing.isAvailableAsync());

/** Sends a message. `isLink`: iOS takes an address as a link of its own. */
export async function shareText(
	message: string,
	{ isLink }: { isLink?: boolean } = {},
): Promise<void> {
	await behindAnother<unknown>(async () => {
		const own = android();
		if (own?.share) return own.share(message, null, "text/plain");
		return Share.share(
			isLink && Platform.OS === "ios" ? { url: message } : { message },
		);
	});
}

/** Resolves once the share sheet is done with the file, so it can be deleted. */
export async function shareFile(file: File, kind: Kind): Promise<void> {
	if (!(await canShareFiles())) throw new Error("no share sheet");
	await behindAnother<unknown>(async () => {
		const own = android();
		return own?.share
			? own.share(null, file.contentUri, kind.mimeType)
			: Sharing.shareAsync(file.uri, kind);
	});
}

/**
 * Lets the person keep a copy of the file. iOS has that in its share sheet;
 * Android asks where, and a phone with nothing to ask with gets the share sheet.
 * True once the copy is there, false when the person chose no place, null after
 * a share sheet: that one does not say what became of the file.
 */
export async function saveFile(
	file: File,
	kind: Kind,
): Promise<boolean | null> {
	const save = android()?.saveDocument;
	if (save)
		try {
			return await behindAnother(() =>
				save(file.contentUri, file.name, kind.mimeType),
			);
		} catch (error) {
			if ((error as { code?: string }).code !== "ERR_NO_PICKER") throw error;
		}
	await shareFile(file, kind);
	return null;
}
