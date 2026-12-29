import { Text } from "react-native";
import { clearOutside, takeOver } from "@/auth/outside";
import { act, mount, words } from "../../test/harness";
import {
	AfterUrlCache,
	EMPTY_WAIT_MS,
	emptyUrlCacheAfterUpdate,
} from "./url-cache";

const mockEmpty = jest.fn(async () => {});
jest.mock("../../modules/app-cover/urlCache", () => ({
	UrlCache: { empty: () => mockEmpty() },
}));
const mockSchedule = jest.fn(async () => {});
jest.mock("@/push/apns", () => ({
	apns: { schedule: () => mockSchedule(), dismissShown: async () => {} },
}));
const mockSweep = jest.fn();
jest.mock("@/features/settings/security/exportFiles", () => ({
	sweepExports: (how: unknown) => mockSweep(how),
}));
const mockClear = jest.fn(async () => {});
jest.mock("../../modules/this-phone", () => ({
	ThisPhone: { clear: () => mockClear() },
}));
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
	getErrorLog: () => ({ clear: async () => undefined }),
}));

beforeEach(() => {
	mockEmpty.mockReset().mockResolvedValue(undefined);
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
	// What is kept out of the backups goes with it, and keeps nobody from leaving.
	expect(mockClear).toHaveBeenCalledTimes(2);
	mockClear.mockRejectedValueOnce(new Error("no"));
	await clearOutside();
});

it("takes exported files and picked pictures with an account that leaves or gives way, and never with the same one", async () => {
	mockSweep.mockClear();
	await clearOutside();
	expect(mockSweep.mock.calls).toEqual([[{ evenInUse: true }]]);
	await takeOver("a", null);
	await takeOver("a", null);
	expect(mockSweep).toHaveBeenCalledTimes(1);
	await takeOver("b", null);
	expect(mockSweep).toHaveBeenCalledTimes(2);
});

it("clears reminders without waiting for the cache", async () => {
	jest.useFakeTimers();
	mockSchedule.mockClear();
	mockEmpty.mockReturnValue(new Promise<void>(() => {}));
	const leaving = clearOutside();
	await jest.advanceTimersByTimeAsync(0);
	expect(mockSchedule).toHaveBeenCalledTimes(1);
	await jest.advanceTimersByTimeAsync(EMPTY_WAIT_MS);
	await leaving;
	jest.useRealTimers();
});

it("goes on when the system does not answer, and tries again next time", async () => {
	jest.useFakeTimers();
	mockEmpty.mockReturnValueOnce(new Promise<void>(() => {}));
	const view = await mount(
		<AfterUrlCache>
			<Text>app</Text>
		</AfterUrlCache>,
	);
	expect(words(view)).not.toContain("app");
	await act(
		async () => void (await jest.advanceTimersByTimeAsync(EMPTY_WAIT_MS)),
	);
	expect(words(view)).toContain("app");
	expect(mockKept.size).toBe(0);
	jest.useRealTimers();
});
