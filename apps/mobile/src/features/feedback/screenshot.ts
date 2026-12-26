import { FEEDBACK_SCREENSHOT_MAX_BYTES } from "@retrospend/api-contract/feedback-client";
import { File as FsFile } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import {
	keepInExports,
	whilePicking,
} from "@/features/settings/security/exportFiles";
import { asFile } from "@/lib/asFile";
import { behindAnother } from "@/protection/app-cover";

export type ScreenshotPick =
	| { status: "picked"; uri: string }
	| { status: "canceled" }
	| { status: "tooLarge" };

interface ViewShot {
	captureScreen(options: {
		format: "jpg";
		quality: number;
		result: "tmpfile";
	}): Promise<string>;
}

/**
 * A picture of the screen the person was on, as a temporary JPEG, or null
 * when the system cannot take one. The module loads only when asked, so the
 * app starts without it.
 */
export async function captureScreen(): Promise<string | null> {
	try {
		const shot = require("react-native-view-shot") as ViewShot;
		const taken = await shot.captureScreen({
			format: "jpg",
			quality: 0.7,
			result: "tmpfile",
		});
		try {
			return keepInExports(taken);
		} catch {
			// No sweep knows where the library writes: not left there.
			discardTempImage(taken);
			return null;
		}
	} catch {
		return null;
	}
}

/**
 * An image from the library, not cropped. An iPhone's photos are HEIC, which
 * the server refuses and the picker's own quality setting leaves as they are:
 * the compatible mode asks iOS for a JPEG. Over the server's limit (5 MB) is
 * refused here, so nothing is sent.
 */
export function pickScreenshot(): Promise<ScreenshotPick> {
	return whilePicking(async () => {
		const result = await behindAnother(() =>
			ImagePicker.launchImageLibraryAsync({
				mediaTypes: ["images"],
				allowsEditing: false,
				quality: 0.8,
				preferredAssetRepresentationMode:
					ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
			}),
		);
		const asset = result.canceled ? null : result.assets[0];
		if (!asset) return { status: "canceled" };
		if ((asset.fileSize ?? 0) > FEEDBACK_SCREENSHOT_MAX_BYTES)
			return { status: "tooLarge" };
		try {
			return { status: "picked", uri: keepInExports(asset.uri) };
		} catch {
			// Nothing is attached, and what the picker wrote is swept.
			return { status: "canceled" };
		}
	});
}

/** The picture as a file for the multipart upload; null when it is over the limit. */
export async function readScreenshot(uri: string): Promise<File | null> {
	const blob = await (await fetch(uri)).blob();
	return blob.size > FEEDBACK_SCREENSHOT_MAX_BYTES ? null : asFile(blob);
}

/**
 * Deletes a temporary picture (the screen capture, or a copy the picker made)
 * once it has been sent or the sheet was left. A failure leaves it to the
 * system, which clears its cache folders.
 */
export function discardTempImage(uri: string | null | undefined): void {
	if (!uri) return;
	try {
		const file = new FsFile(uri);
		if (file.exists) file.delete();
	} catch {
		// The system clears the cache folder too.
	}
}
