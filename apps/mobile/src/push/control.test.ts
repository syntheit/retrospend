import { createMemoryStore } from "@/data/store";

jest.mock("./apns", () => ({
	apns: {
		supported: true,
		permission: jest.fn(),
		requestPermission: jest.fn(),
		setupCategories: jest.fn(async () => undefined),
		deviceToken: jest.fn(),
		unregister: jest.fn(),
		onTokenChange: jest.fn(),
		onTap: jest.fn(),
		schedule: jest.fn(async () => undefined),
	},
}));
jest.mock("./local", () => ({ local: { supported: false } }));
jest.mock("./background", () => ({
	startPolling: async () => undefined,
	stopPolling: async () => undefined,
}));
jest.mock("./texts", () => ({
	channelDefs: () => [],
	makeTranslator: () => null,
}));

import { apns } from "./apns";
import { createPushControl } from "./control";
import { createEnabledStore } from "./enabled";
import { createFeedState } from "./feed";

const mockApns = apns as unknown as {
	permission: jest.Mock;
	requestPermission: jest.Mock;
	deviceToken: jest.Mock;
	unregister: jest.Mock;
};
const TOKEN = "ab".repeat(32);

/** Whether the account is still the one signed in. */
let isCurrent = true;

function setup(sandbox = false) {
	const store = createMemoryStore();
	const register = jest.fn(async (_input: unknown) => ({ id: "d1" }));
	const remove = jest.fn(async (_input: unknown) => ({ ok: true }));
	const control = createPushControl({
		store,
		api: { push: { register, remove } } as never,
		who: { baseUrl: "https://s", meId: "me" },
		sandbox,
		isCurrent: async () => isCurrent,
	});
	return {
		store,
		register,
		remove,
		control,
		enabled: createEnabledStore(store),
	};
}

beforeEach(() => {
	jest.clearAllMocks();
	isCurrent = true;
	mockApns.permission.mockResolvedValue("granted");
});

describe("push control on iOS", () => {
	it("asks for permission first and registers nothing when it is refused", async () => {
		mockApns.requestPermission.mockResolvedValue("denied");
		const { control, register, enabled } = setup();
		expect(await control.enable()).toBe("denied");
		expect(mockApns.deviceToken).not.toHaveBeenCalled();
		expect(register).not.toHaveBeenCalled();
		expect(await enabled.get()).toBeNull();
	});

	it("registers the token and turns the switch on", async () => {
		mockApns.requestPermission.mockResolvedValue("granted");
		mockApns.deviceToken.mockResolvedValue(TOKEN);
		const { control, register, enabled } = setup(true);
		expect(await control.enable()).toBe("on");
		expect(register).toHaveBeenCalledWith(
			expect.objectContaining({ token: TOKEN, apnsSandbox: true }),
		);
		expect(await enabled.get()).toEqual({ baseUrl: "https://s", meId: "me" });
	});

	it("stays off when the system gives no token", async () => {
		mockApns.requestPermission.mockResolvedValue("granted");
		mockApns.deviceToken.mockResolvedValue(null);
		const { control, enabled } = setup();
		expect(await control.enable()).toBe("unavailable");
		expect(await enabled.get()).toBeNull();
	});

	it("registers again at start only while Push is on", async () => {
		mockApns.deviceToken.mockResolvedValue(TOKEN);
		const { control, register, enabled } = setup();
		await control.refresh();
		expect(register).not.toHaveBeenCalled();
		await enabled.set({ baseUrl: "https://s", meId: "me" });
		await control.refresh();
		expect(register).toHaveBeenCalledTimes(1);
	});

	it("does not register a new token while Push is off", async () => {
		const { control, register } = setup();
		await control.registerToken(TOKEN);
		expect(register).not.toHaveBeenCalled();
	});

	it("removes the device and the switch when turned off", async () => {
		mockApns.requestPermission.mockResolvedValue("granted");
		mockApns.deviceToken.mockResolvedValue(TOKEN);
		const { control, remove, enabled } = setup();
		await control.enable();
		await control.disable();
		expect(remove).toHaveBeenCalledWith({ id: "d1" });
		expect(await enabled.get()).toBeNull();
	});
});

it("after a sign-out unregistered the phone, the next account with Push on asks the system for the token again and registers it", async () => {
	let registered = false;
	mockApns.deviceToken.mockImplementation(async () => {
		registered = true;
		return TOKEN;
	});
	mockApns.unregister.mockImplementation(async () => {
		registered = false;
	});
	await setup().control.refresh();
	await apns.unregister();
	const next = setup();
	await next.enabled.set({ baseUrl: "https://s", meId: "me" });
	await next.control.refresh();
	expect(registered).toBe(true);
	expect(next.register).toHaveBeenCalledWith(
		expect.objectContaining({ token: TOKEN }),
	);
});

describe("a session that ended", () => {
	it("leaves the switch, the cursor and the registration off, and asks no server", async () => {
		const { store, enabled } = setup();
		await enabled.set({ baseUrl: "https://s", meId: "me" });
		const feed = createFeedState(store, "https://s|me");
		await feed.setCursor("c1");
		await store.set("push.registration.https://s|me", "{}");
		await createPushControl({
			store,
			api: null,
			who: { baseUrl: "https://s", meId: "me" },
			sandbox: false,
			isCurrent: async () => false,
		}).disable();
		expect(await store.keys("")).toEqual([]);
	});
});

describe("an address that iOS was slow to give", () => {
	async function slow(meanwhile: (s: ReturnType<typeof setup>) => unknown) {
		const s = setup();
		await s.enabled.set({ baseUrl: "https://s", meId: "me" });
		mockApns.deviceToken.mockImplementation(async () => {
			await meanwhile(s);
			return TOKEN;
		});
		await s.control.refresh();
		return s.register;
	}

	it("is registered while nothing changed", async () => {
		expect(await slow(() => undefined)).toHaveBeenCalledTimes(1);
	});

	it("is not registered once Push was turned off", async () => {
		expect(await slow((s) => s.enabled.clear())).not.toHaveBeenCalled();
	});

	it("is not registered, nor turned on, for an account that is not signed in any more", async () => {
		const leaves = () => {
			isCurrent = false;
		};
		expect(await slow(leaves)).not.toHaveBeenCalled();
		const { control, enabled, register } = setup();
		mockApns.requestPermission.mockResolvedValue("granted");
		expect(await control.enable()).toBe("unavailable");
		expect(await enabled.get()).toBeNull();
		expect(register).not.toHaveBeenCalled();
	});
});
