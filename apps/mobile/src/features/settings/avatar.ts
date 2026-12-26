import { AVATAR_MAX_BYTES } from "@retrospend/api-contract";
import * as ImagePicker from "expo-image-picker";
import { asFile } from "@/lib/asFile";
import { behindAnother } from "@/protection/app-cover";
import { whilePicking } from "./security/exportFiles";

export type AvatarSource = "camera" | "library";

export type AvatarPick =
	| { status: "picked"; uri: string }
	| { status: "canceled" }
	| { status: "denied" }
	| { status: "tooLarge" };

/**
 * Asks for a photo and crops it square (the picker's own crop screen). A
 * JPEG comes back, because the picker re-encodes when it crops, so phones
 * that shoot HEIC still send a type the server accepts (JPEG, PNG, WebP,
 * GIF). The camera asks for its permission first; the library needs none.
 * Over the server's limit (5 MB) is refused here, so nothing is sent.
 */
export async function pickAvatar(source: AvatarSource): Promise<AvatarPick> {
	if (source === "camera") {
		// Whether there is anything to ask comes first: a question covers the app.
		const known = await ImagePicker.getCameraPermissionsAsync();
		const allowed = known.granted
			? known
			: await behindAnother(() => ImagePicker.requestCameraPermissionsAsync());
		if (!allowed.granted) return { status: "denied" };
	}
	const options: ImagePicker.ImagePickerOptions = {
		mediaTypes: ["images"],
		allowsEditing: true,
		aspect: [1, 1],
		quality: 0.9,
	};
	const result = await behindAnother(() =>
		source === "camera"
			? ImagePicker.launchCameraAsync(options)
			: ImagePicker.launchImageLibraryAsync(options),
	);
	const asset = result.canceled ? null : result.assets[0];
	if (!asset) return { status: "canceled" };
	if ((asset.fileSize ?? 0) > AVATAR_MAX_BYTES) return { status: "tooLarge" };
	return { status: "picked", uri: asset.uri };
}

/** The picked picture as a file for the multipart upload. */
export async function readAvatar(uri: string): Promise<File> {
	return asFile(await (await fetch(uri)).blob());
}

/**
 * Picks a photo and hands it to `send`. The phone keeps no copy of it, sent,
 * refused, failed or given up.
 */
export function sendAvatar(
	source: AvatarSource,
	send: (file: File) => Promise<unknown>,
): Promise<"sent" | "canceled" | "denied" | "tooLarge"> {
	return whilePicking(async () => {
		const picked = await pickAvatar(source);
		if (picked.status !== "picked") return picked.status;
		const file = await readAvatar(picked.uri);
		if (file.size > AVATAR_MAX_BYTES) return "tooLarge";
		await send(file);
		return "sent";
	});
}
