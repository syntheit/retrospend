import { FEEDBACK_SCREENSHOT_MAX_BYTES } from "@retrospend/api-contract/feedback-client";
import * as ImagePicker from "expo-image-picker";
import { disk, File } from "../../../test/fileSystem";
import { captureScreen, pickScreenshot } from "./screenshot";

jest.mock("@retrospend/api-contract/feedback-client", () => ({
	FEEDBACK_SCREENSHOT_MAX_BYTES: 5 * 1024 * 1024,
}));
jest.mock("expo-file-system", () => require("../../../test/fileSystem"));
jest.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: jest.fn(),
	UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
}));

const picks = (fileSize: number) =>
	jest
		.mocked(ImagePicker.launchImageLibraryAsync)
		.mockImplementationOnce(async () => {
			disk.set("cache/ImagePicker/shot.jpg", "pixels");
			return {
				canceled: false,
				assets: [{ uri: "cache/ImagePicker/shot.jpg", fileSize }],
			} as unknown as ImagePicker.ImagePickerResult;
		});

jest.mock("react-native-view-shot", () => ({
	captureScreen: async () => {
		require("../../../test/fileSystem").disk.set("tmp/screen.jpg", "figures");
		return "tmp/screen.jpg";
	},
}));
const noMove = () =>
	jest.spyOn(File.prototype, "moveSync").mockImplementationOnce(() => {
		throw new Error("no space");
	});

beforeEach(() => disk.clear());

it("moves the picked image to the exports, where the sheet deletes it", async () => {
	picks(1);
	expect(await pickScreenshot()).toEqual({
		status: "picked",
		uri: "cache/exports/shot.jpg",
	});
	expect([...disk.keys()]).toEqual(["cache/exports/shot.jpg"]);
	expect(new File("cache/exports/shot.jpg").textSync()).toBe("pixels");
});

// Seen on iOS 27: without it the picker hands over the photo's own HEIC, and the
// report arrived without its picture.
it("asks iOS for a JPEG, which the server takes, in place of a HEIC photo", async () => {
	picks(1);
	await pickScreenshot();
	expect(ImagePicker.launchImageLibraryAsync).toHaveBeenLastCalledWith(
		expect.objectContaining({ preferredAssetRepresentationMode: "compatible" }),
	);
});

it("keeps no copy of an image over the limit", async () => {
	picks(FEEDBACK_SCREENSHOT_MAX_BYTES + 1);
	expect(await pickScreenshot()).toEqual({ status: "tooLarge" });
	expect(disk.size).toBe(0);
});

it("keeps the picture of the screen readable at the address it gives", async () => {
	const uri = await captureScreen();
	expect([...disk.keys()]).toEqual([uri]);
	expect(new File(uri as string).textSync()).toBe("figures");
});

it("leaves no picture of the screen that it could not move", async () => {
	noMove();
	expect(await captureScreen()).toBeNull();
	expect(disk.size).toBe(0);
});

it("attaches nothing, and keeps nothing, when a picked image cannot be moved", async () => {
	picks(1);
	noMove();
	expect(await pickScreenshot()).toEqual({ status: "canceled" });
	expect(disk.size).toBe(0);
});
