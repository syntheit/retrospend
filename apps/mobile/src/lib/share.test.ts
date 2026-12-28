import type { File } from "expo-file-system";
import { Platform } from "react-native";
import { saveFile, shareFile, shareText } from "./share";

const mockLibrary = jest.fn(async (..._: unknown[]) => undefined);
jest.mock("expo-sharing", () => ({
	isAvailableAsync: async () => true,
	shareAsync: (...given: unknown[]) => mockLibrary(...given),
}));
const mockOwnShare = jest.fn(async (..._: unknown[]) => undefined);
const mockSave = jest.fn(async (..._: unknown[]) => true);
jest.mock("../../modules/surfaces", () => ({
	RetrospendSurfaces: {
		share: (...given: unknown[]) => mockOwnShare(...given),
		saveDocument: (...given: unknown[]) => mockSave(...given),
	},
}));
const mockCovered = jest.fn();
jest.mock("@/protection/app-cover", () => ({
	behindAnother: (open: () => Promise<unknown>) => {
		mockCovered();
		return open();
	},
}));

const KEY = {
	uri: "file:///cache/exports/key.txt",
	contentUri: "content://app/key.txt",
	name: "key.txt",
} as unknown as File;
const TEXT = { mimeType: "text/plain", UTI: "public.plain-text" };
beforeEach(() => jest.clearAllMocks());

describe("on Android", () => {
	let os: { restore(): void };
	beforeEach(() => {
		os = jest.replaceProperty(Platform, "OS", "android");
	});
	afterEach(() => os.restore());

	it("a file is saved where the system asks, never through the share sheet", async () => {
		expect(await saveFile(KEY, TEXT)).toBe(true);
		expect(mockSave).toHaveBeenCalledWith(
			"content://app/key.txt",
			"key.txt",
			"text/plain",
		);
		expect([mockOwnShare, mockLibrary].map((f) => f.mock.calls)).toEqual([
			[],
			[],
		]);
		expect(mockCovered).toHaveBeenCalledTimes(1);
	});

	it("choosing no place is no failure, and a file that was not saved is one", async () => {
		mockSave.mockResolvedValueOnce(false);
		expect(await saveFile(KEY, TEXT)).toBe(false);
		mockSave.mockRejectedValueOnce(
			Object.assign(new Error("full"), { code: "ERR_NOT_SAVED" }),
		);
		await expect(saveFile(KEY, TEXT)).rejects.toThrow("full");
		expect(mockOwnShare).not.toHaveBeenCalled();
	});

	it("a phone with nothing to ask with gets the share sheet", async () => {
		mockSave.mockRejectedValueOnce(
			Object.assign(new Error("none"), { code: "ERR_NO_PICKER" }),
		);
		expect(await saveFile(KEY, TEXT)).toBeNull();
		expect(mockOwnShare).toHaveBeenCalledWith(
			null,
			"content://app/key.txt",
			"text/plain",
		);
	});

	it("shares through the sheet that leaves this app out", async () => {
		await shareFile(KEY, TEXT);
		await shareText("Hello");
		expect(mockOwnShare.mock.calls).toEqual([
			[null, "content://app/key.txt", "text/plain"],
			["Hello", null, "text/plain"],
		]);
		expect(mockLibrary).not.toHaveBeenCalled();
		expect(mockCovered).toHaveBeenCalledTimes(2);
	});
});

it("on iOS saving is in the share sheet, which does not say whether it was saved", async () => {
	expect(await saveFile(KEY, TEXT)).toBeNull();
	expect(mockLibrary).toHaveBeenCalledWith(KEY.uri, TEXT);
	expect([mockSave, mockOwnShare].map((f) => f.mock.calls)).toEqual([[], []]);
});
