import { FEEDBACK_SCREENSHOT_MAX_BYTES } from "@retrospend/api-contract/feedback-client";
import * as ImagePicker from "expo-image-picker";
import { pickScreenshot } from "./screenshot";

jest.mock("@retrospend/api-contract/feedback-client", () => ({
	FEEDBACK_SCREENSHOT_MAX_BYTES: 5 * 1024 * 1024,
}));
const mockDisk = new Set<string>();
jest.mock("expo-file-system", () => {
	class Entry {
		uri: string;
		constructor(...parts: (string | { uri: string })[]) {
			this.uri = parts
				.map((p) => (typeof p === "string" ? p : p.uri))
				.join("/");
		}
		get name() {
			return this.uri.split("/").pop();
		}
		exists = true;
		list() {
			return [...mockDisk]
				.filter((path) => path.startsWith(`${this.uri}/`))
				.map((path) => new Entry(path));
		}
		move(to: { uri: string }) {
			mockDisk.delete(this.uri);
			this.uri = to.uri;
			mockDisk.add(this.uri);
		}
		delete() {
			mockDisk.delete(this.uri);
		}
	}
	return { Directory: Entry, File: Entry, Paths: { cache: { uri: "cache" } } };
});
jest.mock("expo-image-picker", () => ({ launchImageLibraryAsync: jest.fn() }));

const picks = (fileSize: number) =>
	jest
		.mocked(ImagePicker.launchImageLibraryAsync)
		.mockImplementationOnce(async () => {
			mockDisk.add("cache/ImagePicker/shot.jpg");
			return {
				canceled: false,
				assets: [{ uri: "cache/ImagePicker/shot.jpg", fileSize }],
			} as unknown as ImagePicker.ImagePickerResult;
		});

beforeEach(() => mockDisk.clear());

it("moves the picked image to the exports, where the sheet deletes it", async () => {
	picks(1);
	expect(await pickScreenshot()).toEqual({
		status: "picked",
		uri: "cache/exports/shot.jpg",
	});
	expect([...mockDisk]).toEqual(["cache/exports/shot.jpg"]);
});

it("keeps no copy of an image over the limit", async () => {
	picks(FEEDBACK_SCREENSHOT_MAX_BYTES + 1);
	expect(await pickScreenshot()).toEqual({ status: "tooLarge" });
	expect(mockDisk.size).toBe(0);
});
