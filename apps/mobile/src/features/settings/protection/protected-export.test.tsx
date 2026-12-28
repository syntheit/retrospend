import { Platform } from "react-native";
import { accountScope } from "@/data/scope";
import { protectionState } from "@/protection/state";
import { act, flush, renderHook, world } from "../../../../test/harness";
import { useProtectedExport } from "./useProtectedExport";

// The phone's own readable copy: said to be readable first, and gone after.
const mockLifecycle = {
	exportData: jest.fn(),
	isPartial: async () => mockPartial,
	subscribe: () => () => undefined,
};
let mockPartial = false;
jest.mock("@/protection/lifecycle-context", () => ({
	useLifecycle: () => mockLifecycle,
}));
const mockAlert = jest.fn();
jest.mock("@/ui/alert", () => ({
	showAlert: (...a: unknown[]) => mockAlert(...a),
}));
jest.mock("@/lib/secure-store", () => ({
	secureStore: {
		getItemAsync: async () => null,
		setItemAsync: async () => undefined,
	},
}));
const mockFiles = new Set<string>();
jest.mock("expo-file-system", () => ({
	File: class {
		uri: string;
		constructor(path: string) {
			this.uri = path;
		}
		get exists() {
			return mockFiles.has(this.uri);
		}
		delete() {
			mockFiles.delete(this.uri);
		}
	},
	Directory: class {},
	Paths: {},
}));
const mockShare = jest.fn();
let mockSheet = true;
jest.mock("expo-sharing", () => ({
	isAvailableAsync: async () => mockSheet,
	shareAsync: (uri: string) => mockShare(uri),
}));

const mockSaveDocument = jest.fn();
jest.mock("../../../../modules/surfaces", () => ({
	RetrospendSurfaces: {
		share: jest.fn(),
		saveDocument: () => mockSaveDocument(),
	},
}));

const URI = "file:///copy.zip";
beforeEach(async () => {
	mockAlert.mockReset();
	mockSaveDocument.mockReset();
	mockShare.mockReset().mockImplementation(async () => {
		expect(mockFiles.has(URI)).toBe(true);
	});
	mockSheet = true;
	mockPartial = false;
	mockFiles.clear();
	mockLifecycle.exportData.mockReset().mockImplementation(async () => {
		mockFiles.add(URI);
		return { uri: URI };
	});
	await protectionState.learn(accountScope("https://example.test", "me1"), {
		protection: "ON",
	});
});

async function ask() {
	const { result } = await renderHook(
		useProtectedExport as () => { run(): void } | null,
	);
	act(() => result.current?.run());
	const [title, body, buttons] = mockAlert.mock.calls[0] as [
		string,
		string,
		{ text: string; style?: string; onPress?: () => void }[],
	];
	return { title, body, buttons };
}
const confirm = async (buttons: { text: string; onPress?: () => void }[]) => {
	await act(async () => buttons.find((b) => b.text === "Export")?.onPress?.());
	await flush();
};

it("says the copy is readable before it makes one, and Cancel makes none", async () => {
	const { title, body, buttons } = await ask();
	expect([title, body]).toEqual([
		"Export a readable copy?",
		"Anyone who has the file can read it.",
	]);
	expect(buttons.map((b) => [b.text, b.style, typeof b.onPress])).toEqual([
		["Cancel", "cancel", "function"],
		["Export", undefined, "function"],
	]);
	expect(mockLifecycle.exportData).not.toHaveBeenCalled();
	expect(mockShare).not.toHaveBeenCalled();
});

it("says first that the copy may be missing records", async () => {
	mockPartial = true;
	expect((await ask()).body).toBe(
		"It may be missing records, and anyone who has the file can read it.",
	);
});

it("deletes the file once the share sheet closes, sent or canceled", async () => {
	await confirm((await ask()).buttons);
	expect(mockShare).toHaveBeenCalledWith(URI);
	expect(mockFiles.size).toBe(0);
	expect(world.toast.show).not.toHaveBeenCalled();
});

it.each([
	["says so once the copy is where the person chose", true, 1],
	["says nothing when no place was chosen", false, 0],
])("on Android it %s", async (_, answer, said) => {
	const os = jest.replaceProperty(Platform, "OS", "android");
	mockSaveDocument.mockResolvedValue(answer);
	await confirm((await ask()).buttons);
	os.restore();
	expect(mockSaveDocument).toHaveBeenCalledTimes(1);
	expect(mockFiles.size).toBe(0);
	expect(world.toast.show.mock.calls).toEqual(
		Array(said).fill([{ message: "Data exported" }]),
	);
});

it.each([
	["sharing throws", () => mockShare.mockRejectedValue(new Error("no"))],
	[
		"there is no share sheet",
		() => {
			mockSheet = false;
		},
	],
])("deletes the file when %s, and says it failed", async (_, broken) => {
	broken();
	await confirm((await ask()).buttons);
	expect(mockLifecycle.exportData).toHaveBeenCalledTimes(1);
	expect(mockFiles.size).toBe(0);
	expect(world.toast.show).toHaveBeenCalledWith({
		message: "Couldn't export.",
	});
});
