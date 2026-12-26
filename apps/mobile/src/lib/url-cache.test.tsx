import { Text } from "react-native";
import { clearOutside } from "@/auth/outside";
import { act, mount, words } from "../../test/harness";
import { AfterUrlCache, emptyUrlCacheAfterUpdate } from "./url-cache";

const mockEmpty = jest.fn(async () => {});
jest.mock("../../modules/app-cover/urlCache", () => ({
	UrlCache: { empty: () => mockEmpty() },
}));
jest.mock("@/push/apns", () => ({ apns: { schedule: async () => {} } }));
const mockKept = new Map<string, string>();
jest.mock("@/data/sqlite-store", () => ({
	deviceStore: {
		get: async (key: string) => mockKept.get(key) ?? null,
		set: async (key: string, value: string) => void mockKept.set(key, value),
		delete: async (key: string) => void mockKept.delete(key),
	},
}));
let mockBuild = "1";
jest.mock("@/features/feedback/runtime", () => ({
	appFacts: () => ({ appVersion: "0.5.0", build: mockBuild }),
}));

beforeEach(() => {
	mockEmpty.mockReset();
	mockKept.clear();
	mockBuild = "1";
});

it("empties once for each app version", async () => {
	await emptyUrlCacheAfterUpdate();
	await emptyUrlCacheAfterUpdate();
	expect(mockEmpty).toHaveBeenCalledTimes(1);
	mockBuild = "2";
	await emptyUrlCacheAfterUpdate();
	expect(mockEmpty).toHaveBeenCalledTimes(2);
});

it("tries again at the next start when it could not run", async () => {
	mockEmpty.mockRejectedValueOnce(new Error("no"));
	await emptyUrlCacheAfterUpdate();
	await emptyUrlCacheAfterUpdate();
	expect(mockEmpty).toHaveBeenCalledTimes(2);
});

it("starts the app only after it, also when it fails", async () => {
	let fail: (error: Error) => void = () => {};
	mockEmpty.mockReturnValueOnce(
		new Promise<void>((_done, reject) => {
			fail = reject;
		}),
	);
	const view = await mount(
		<AfterUrlCache>
			<Text>app</Text>
		</AfterUrlCache>,
	);
	expect(words(view)).not.toContain("app");
	await act(async () => fail(new Error("no")));
	expect(words(view)).toContain("app");
});

it("empties when an account leaves the phone, every time", async () => {
	await clearOutside();
	await clearOutside();
	expect(mockEmpty).toHaveBeenCalledTimes(2);
});
