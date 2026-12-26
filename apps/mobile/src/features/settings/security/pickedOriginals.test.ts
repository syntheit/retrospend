import { Platform } from "react-native";
import { sweepExports, whilePicking } from "./exportFiles";

// What iOS leaves of a cropped photo in the app's tmp folder, with the
// library's own path code over the addresses a real iPhone has.

const APP = "file:///var/mobile/Containers/Data/Application/0B7E1F52-AB/";
const mockCaches = `${APP}Library/Caches/`;
const mockDisk = new Set<string>();
/** A file the system does not let go of. */
let mockStuck = "";

jest.mock("expo-file-system", () => {
	const { PathUtilities } = jest.requireActual(
		require
			.resolve("expo-file-system/package.json")
			.replace("package.json", "build/pathUtilities"),
	);
	class Entry {
		uri: string;
		constructor(...parts: string[]) {
			this.uri = PathUtilities.join(...parts);
		}
		get name() {
			return PathUtilities.basename(this.uri);
		}
		get exists() {
			return [...mockDisk].some(
				(path) => path === this.uri || path.startsWith(`${this.uri}/`),
			);
		}
		list() {
			const inside = [...mockDisk]
				.filter((path) => path.startsWith(`${this.uri}/`))
				.map((path) => path.slice(this.uri.length + 1).split("/")[0] ?? "");
			return [...new Set(inside)].map((name) => new Entry(this.uri, name));
		}
		delete() {
			if (this.uri === mockStuck) throw new Error("busy");
			for (const path of [...mockDisk])
				if (path === this.uri || path.startsWith(`${this.uri}/`))
					mockDisk.delete(path);
		}
	}
	return {
		Directory: Entry,
		File: Entry,
		Paths: {
			get cache() {
				return mockCaches;
			},
		},
	};
});

const TMP = `${APP}tmp/`;
const PHOTO = `${TMP}FFC560A2-4640-48B0-9681-8D7050E0552C.jpeg`;
const CROP = `${mockCaches}ImagePicker/62080193-1C2D-4E5F-8A9B-0C1D2E3F4A5B.jpg`;
const NOT_OURS = [
	`${TMP}ReactNative/7A72BA23-5FCC-4EC8-916B-4FF245D108E0.jpg`,
	`${TMP}CFNetworkDownload_a1B2c3.tmp`,
	`${TMP}etilqs_0123456789abcdef`,
	`${TMP}7A72BA23-5FCC-4EC8-916B-4FF245D108E0`,
	`${TMP}7A72BA23-5FCC-4EC8-916B-4FF245D108E0.tmp`,
	`${TMP}chart.png`,
	`${APP}Documents/7A72BA23-5FCC-4EC8-916B-4FF245D108E0.jpeg`,
	`${APP}Library/Caches/7A72BA23-5FCC-4EC8-916B-4FF245D108E0.jpeg`,
];

const system = Platform.OS;
beforeEach(() => {
	mockDisk.clear();
	mockStuck = "";
	for (const path of NOT_OURS) mockDisk.add(path);
});
afterEach(() => {
	Platform.OS = system;
});
const onSystem = (os: typeof Platform.OS) => {
	Platform.OS = os;
};
const pick = () => {
	mockDisk.add(CROP);
	mockDisk.add(PHOTO);
};

it("deletes the original with the crop once the picture was used, and nothing else in tmp", async () => {
	onSystem("ios");
	await whilePicking(async () => pick());
	expect([...mockDisk]).toEqual(NOT_OURS);
});

it("sweeps the originals of earlier runs, of every kind the photo library gives", () => {
	onSystem("ios");
	pick();
	for (const kind of [
		"png",
		"heic",
		"HEIC",
		"gif",
		"jpg",
		"webp",
		"avif",
		"nef",
	])
		mockDisk.add(`${TMP}7A72BA23-5FCC-4EC8-916B-4FF245D108E1.${kind}`);
	sweepExports();
	expect([...mockDisk]).toEqual(NOT_OURS);
});

it("keeps the original of a picture in use, unless told to take that too", async () => {
	onSystem("ios");
	await whilePicking(async () => {
		pick();
		sweepExports();
		expect(mockDisk).toContain(PHOTO);
		sweepExports({ evenInUse: true });
		expect([...mockDisk]).toEqual(NOT_OURS);
	});
});

it("goes on past one it cannot delete", () => {
	onSystem("ios");
	const other = `${TMP}00000000-5FCC-4EC8-916B-4FF245D108E0.jpeg`;
	pick();
	mockDisk.add(other);
	mockStuck = PHOTO;
	sweepExports();
	expect([...mockDisk]).toEqual([...NOT_OURS, PHOTO]);
});

it("looks for them on iOS only: on Android that place is outside the app", () => {
	onSystem("android");
	pick();
	sweepExports();
	expect([...mockDisk]).toEqual([...NOT_OURS, PHOTO]);
});
