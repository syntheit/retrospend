import { Platform } from "react-native";
import { forgetUploadNames, uploadNameOf } from "./upload-name";

const mockFiles = new Map<string, string>();
const mockModule = {
	get: async (name: string) => mockFiles.get(name) ?? null,
	set: async (name: string, text: string) => void mockFiles.set(name, text),
	clear: async () => mockFiles.clear(),
};
let mockIsBuiltIn = true;
jest.mock("../../modules/this-phone", () => ({
	get ThisPhone() {
		return mockIsBuiltIn ? mockModule : null;
	},
}));

const platform = Platform.OS;
beforeEach(() => {
	mockFiles.clear();
	mockIsBuiltIn = true;
});
afterEach(() => {
	Platform.OS = platform;
});

it("an iPhone keeps a name for each account, in a file that names neither the server nor the person", async () => {
	Platform.OS = "ios";
	const ana = uploadNameOf("https://money.example.test|ana");
	const bo = uploadNameOf("https://money.example.test|bo");
	expect(await ana?.get()).toBeNull();
	await ana?.set("one");
	expect(await bo?.get()).toBeNull();
	await bo?.set("two");
	expect([await ana?.get(), await bo?.get()]).toEqual(["one", "two"]);
	expect(mockFiles.size).toBe(2);
	for (const file of mockFiles.keys())
		expect(file).toMatch(/^uploads-[0-9a-f]{32}$/);
	await forgetUploadNames();
	expect(await ana?.get()).toBeNull();
});

it("an iPhone app that was built without the module can't say that its stores are current, so it sends nothing", async () => {
	Platform.OS = "ios";
	mockIsBuiltIn = false;
	const name = uploadNameOf("https://money.example.test|ana");
	await expect(name?.get()).rejects.toThrow("out of a backup");
	await expect(name?.set("one")).rejects.toThrow("out of a backup");
	// Nor does it keep anybody from signing out.
	await expect(forgetUploadNames()).resolves.toBeUndefined();
});

it("Android keeps none, as no backup of it has the stores", () => {
	Platform.OS = "android";
	expect(uploadNameOf("https://money.example.test|ana")).toBeUndefined();
});
