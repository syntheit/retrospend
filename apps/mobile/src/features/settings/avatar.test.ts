import { AVATAR_MAX_BYTES } from "@retrospend/api-contract";
import * as ImagePicker from "expo-image-picker";
import { pickAvatar, readAvatar, sendAvatar } from "./avatar";

// The contract's runtime is ESM; only the limit is needed here.
jest.mock("@retrospend/api-contract", () => ({
	AVATAR_MAX_BYTES: 5 * 1024 * 1024,
}));
/** What the picker's folder holds. */
const mockFiles = new Set<string>();
jest.mock("expo-file-system", () => ({
	Directory: class {
		exists = true;
		list = () =>
			[...mockFiles].map((path) => ({
				exists: true,
				delete: () => mockFiles.delete(path),
			}));
	},
	Paths: { cache: "cache" },
}));
let mockGranted = false;
jest.mock("expo-image-picker", () => ({
	getCameraPermissionsAsync: jest.fn(async () => ({ granted: mockGranted })),
	requestCameraPermissionsAsync: jest.fn(),
	launchCameraAsync: jest.fn(),
	launchImageLibraryAsync: jest.fn(),
}));

const picker = ImagePicker as jest.Mocked<typeof ImagePicker>;

function picked(fileSize?: number) {
	return {
		canceled: false,
		assets: [{ uri: "file:///cache/crop.jpg", fileSize }],
	} as unknown as ImagePicker.ImagePickerResult;
}

describe("pickAvatar", () => {
	beforeEach(() => {
		jest.resetAllMocks();
		mockGranted = false;
		picker.getCameraPermissionsAsync.mockImplementation(
			async () => ({ granted: mockGranted }) as ImagePicker.PermissionResponse,
		);
	});

	it("crops square from the library without asking for a permission", async () => {
		picker.launchImageLibraryAsync.mockResolvedValue(picked(120_000));
		expect(await pickAvatar("library")).toEqual({
			status: "picked",
			uri: "file:///cache/crop.jpg",
		});
		expect(picker.requestCameraPermissionsAsync).not.toHaveBeenCalled();
		expect(picker.launchImageLibraryAsync).toHaveBeenCalledWith(
			expect.objectContaining({ allowsEditing: true, aspect: [1, 1] }),
		);
	});

	it("asks for the camera first and stops when it is refused", async () => {
		picker.requestCameraPermissionsAsync.mockResolvedValue({
			granted: false,
		} as ImagePicker.PermissionResponse);
		expect(await pickAvatar("camera")).toEqual({ status: "denied" });
		expect(picker.launchCameraAsync).not.toHaveBeenCalled();
	});

	it("opens the camera once allowed", async () => {
		picker.requestCameraPermissionsAsync.mockResolvedValue({
			granted: true,
		} as ImagePicker.PermissionResponse);
		picker.launchCameraAsync.mockResolvedValue(picked());
		expect((await pickAvatar("camera")).status).toBe("picked");
	});

	it("asks nothing when the camera is allowed already", async () => {
		mockGranted = true;
		picker.launchCameraAsync.mockResolvedValue(picked());
		expect((await pickAvatar("camera")).status).toBe("picked");
		expect(picker.requestCameraPermissionsAsync).not.toHaveBeenCalled();
	});

	it("reports a canceled pick", async () => {
		picker.launchImageLibraryAsync.mockResolvedValue({
			canceled: true,
			assets: null,
		});
		expect(await pickAvatar("library")).toEqual({ status: "canceled" });
	});

	it("refuses a file over the server's limit before anything is sent", async () => {
		picker.launchImageLibraryAsync.mockResolvedValue(
			picked(AVATAR_MAX_BYTES + 1),
		);
		expect(await pickAvatar("library")).toEqual({ status: "tooLarge" });
	});
});

describe("readAvatar", () => {
	it("reads the picked file as a blob for the multipart upload", async () => {
		const blob = new Blob(["x"], { type: "image/jpeg" });
		const fetchMock = jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValue({ blob: async () => blob } as Response);
		expect(await readAvatar("file:///cache/crop.jpg")).toBe(blob);
		expect(fetchMock).toHaveBeenCalledWith("file:///cache/crop.jpg");
		fetchMock.mockRestore();
	});
});

describe("sendAvatar", () => {
	const PICTURE = "file:///cache/crop.jpg";
	const FILES = ["file:///cache/original.jpg", PICTURE];
	let size = 1;

	beforeEach(() => {
		mockFiles.clear();
		size = 1;
		picker.launchImageLibraryAsync.mockImplementation(async () => {
			for (const file of FILES) mockFiles.add(file);
			return picked();
		});
		jest.spyOn(globalThis, "fetch").mockImplementation(async (uri) => {
			if (!mockFiles.has(String(uri))) throw new Error("no such file");
			return { blob: async () => ({ size }) } as Response;
		});
	});
	afterEach(() => jest.restoreAllMocks());

	it("keeps the picture until it was sent, and no copy after", async () => {
		const send = jest.fn(async () => {
			expect([...mockFiles]).toEqual(FILES);
		});
		expect(await sendAvatar("library", send)).toBe("sent");
		expect(send).toHaveBeenCalledTimes(1);
		expect(mockFiles.size).toBe(0);
	});

	it("keeps no copy when the server refuses it", async () => {
		const send = async () => {
			throw new Error("refused");
		};
		await expect(sendAvatar("library", send)).rejects.toThrow("refused");
		expect(mockFiles.size).toBe(0);
	});

	it("sends nothing over the limit, whichever step sees it, and keeps no copy", async () => {
		const send = jest.fn();
		size = AVATAR_MAX_BYTES + 1;
		expect(await sendAvatar("library", send)).toBe("tooLarge");
		expect(mockFiles.size).toBe(0);
		picker.launchImageLibraryAsync.mockImplementation(async () => {
			for (const file of FILES) mockFiles.add(file);
			return picked(AVATAR_MAX_BYTES + 1);
		});
		expect(await sendAvatar("library", send)).toBe("tooLarge");
		expect(mockFiles.size).toBe(0);
		expect(send).not.toHaveBeenCalled();
	});

	it("keeps nothing of a crop that was given up", async () => {
		picker.launchImageLibraryAsync.mockImplementation(async () => {
			mockFiles.add("file:///cache/original.jpg");
			return { canceled: true, assets: null };
		});
		expect(await sendAvatar("library", jest.fn())).toBe("canceled");
		expect(mockFiles.size).toBe(0);
	});
});
