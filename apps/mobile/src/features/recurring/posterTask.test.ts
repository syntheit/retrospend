import { accountKeyName, type PhoneStore } from "@/data/device-store";
import { type CipherFake, cipherFake } from "../../../test/cipherFake";
import { removeDir, tempDir } from "../../../test/nodeSqlite";
import { startStore } from "../../../test/storeDisk";

// The background task: armed only on Android and only under the dev flag, on
// the Google-free path the push poll already uses (expo-background-task, which
// is AndroidX WorkManager, and expo-task-manager).

const mockPhone = {} as { store: PhoneStore };
const mockRegister = jest.fn(async () => undefined);
const mockUnregister = jest.fn(async () => undefined);
const mockRegistered = jest.fn(async () => false);
const mockDefine = jest.fn();

jest.mock("expo-background-task", () => ({
	registerTaskAsync: (...args: unknown[]) => mockRegister(...(args as [])),
	unregisterTaskAsync: () => mockUnregister(),
	BackgroundTaskResult: { Success: 1, Failed: 2 },
}));
jest.mock("expo-task-manager", () => ({
	defineTask: (...args: unknown[]) => mockDefine(...args),
	isTaskRegisteredAsync: () => mockRegistered(),
}));
jest.mock("@retrospend/api-contract", () => ({}));
jest.mock("@retrospend/api-client", () => ({
	createRetrospendClient: jest.fn(),
}));
jest.mock("@/auth/token-store", () => ({
	createTokenStore: () => ({ get: async () => null }),
}));
jest.mock("@/data/sqlite-store", () => ({
	accountStore: (scope: string) => mockPhone.store.accountStore(scope),
	signedInAccount: () => mockPhone.store.signedInAccount(),
}));

import { createEnabledStore, pushScope } from "@/push/enabled";

// Loaded once: the task is defined when the module loads, before any test clears the mocks.
const android = require("./posterTask.android");
const defined = [...mockDefine.mock.calls];

const who = { baseUrl: "https://s", meId: "me" };
const scope = pushScope(who);
const armed = async () => {
	const account = await startStore(phone).createAccount(scope);
	return createEnabledStore(account.durable, "poster.enabled");
};
const recorded = async () => (await armed()).get();
let dir: string;
let phone: CipherFake;

beforeEach(async () => {
	jest.clearAllMocks();
	dir = tempDir();
	phone = cipherFake(dir);
	mockPhone.store = startStore(phone);
	await mockPhone.store.createAccount(scope);
	await mockPhone.store.setSignedIn(who);
	mockRegistered.mockResolvedValue(false);
});
afterEach(() => {
	delete process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE;
	removeDir(dir);
});

describe("on Android", () => {
	const load = () => android;

	it("defines the task when the module loads", () => {
		expect(defined).toEqual([[android.POSTER_TASK, expect.any(Function)]]);
	});

	it("opens the account's outbox under the scope push and the session use", async () => {
		expect((await android.outboxFor(who)).scope).toBe(pushScope(who));
	});

	it("registers every 15 minutes under the flag, and records who it posts for", async () => {
		process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE = "1";
		const { startPosterTask, POSTER_TASK } = load();
		await startPosterTask(who);
		expect(mockRegister).toHaveBeenCalledWith(POSTER_TASK, {
			minimumInterval: 15,
		});
		expect(await recorded()).toEqual(who);
	});

	it("registers once, however often the app opens", async () => {
		process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE = "1";
		const { startPosterTask } = load();
		mockRegistered.mockResolvedValue(true);
		await startPosterTask(who);
		expect(mockRegister).not.toHaveBeenCalled();
	});

	it("registers nothing and records no one without the flag", async () => {
		const { startPosterTask } = load();
		await startPosterTask(who);
		expect(mockRegister).not.toHaveBeenCalled();
		expect(await recorded()).toBeNull();
	});

	it("a task that wakes without the flag does nothing", async () => {
		const task = defined[0]?.[1];
		await (await armed()).set(who);
		expect(await task()).toBe(1);
		// Still recorded, and nothing was forgotten or armed.
		expect(await recorded()).toEqual(who);
		expect(mockUnregister).not.toHaveBeenCalled();
	});

	it("a task that wakes while the store is not ready fails and forgets no one", async () => {
		process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE = "1";
		jest.spyOn(console, "warn").mockImplementationOnce(() => {});
		await (await armed()).set(who);
		phone.secrets.failing.get = true;
		mockPhone.store = startStore(phone);
		expect(await defined[0]?.[1]()).toBe(2);
		phone.secrets.failing.get = false;
		expect(await recorded()).toEqual(who);
		expect(mockUnregister).not.toHaveBeenCalled();
	});

	it("a task that wakes after the person left does nothing, and makes no key and no file", async () => {
		process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE = "1";
		await (await armed()).set(who);
		// The app signs out in its own JS context; the task still has the store open.
		await startStore(phone).destroyAccount(scope);
		const before = phone.files.size;
		expect(await defined[0]?.[1]()).toBe(1);
		await expect(android.outboxFor(who)).rejects.toThrow("no longer");
		await expect(android.startPosterTask(who)).rejects.toThrow("no longer");
		expect(phone.secrets.values.get(accountKeyName(scope))).toBe("left");
		expect(phone.files.size).toBe(before);
	});
});

describe("not on Android", () => {
	it("arms nothing, with or without the flag", async () => {
		process.env.EXPO_PUBLIC_DEV_DEVICE_ENGINE = "1";
		const { startPosterTask, stopPosterTask } = require("./posterTask");
		await startPosterTask(who);
		await stopPosterTask();
		expect(mockRegister).not.toHaveBeenCalled();
		expect(mockDefine).not.toHaveBeenCalled();
	});
});
