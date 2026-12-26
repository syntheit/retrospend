import { apns } from "./apns.ios";

const mockUnregister = jest.fn(async () => undefined);
const mockDismiss = jest.fn(async () => undefined);
const mockToken = jest.fn(async () => ({ data: "ab" }));
/** The reminders the system will show. */
const mockSet = new Set<string>();
jest.mock("expo-notifications", () => ({
	setNotificationHandler: () => undefined,
	unregisterForNotificationsAsync: () => mockUnregister(),
	getDevicePushTokenAsync: () => mockToken(),
	SchedulableTriggerInputTypes: { DATE: "date" },
	dismissAllNotificationsAsync: () => mockDismiss(),
	cancelAllScheduledNotificationsAsync: async () => void mockSet.clear(),
	scheduleNotificationAsync: async ({ identifier }: { identifier: string }) => {
		await new Promise((done) => setImmediate(done));
		mockSet.add(identifier);
	},
}));

it("unregisters this phone with APNs, and asks the system anew for the token after it", async () => {
	await apns.unregister();
	expect(mockUnregister).toHaveBeenCalledTimes(1);
	// The native call registers with APNs again each time it is made.
	expect(await apns.deviceToken()).toBe("ab");
	expect(mockToken).toHaveBeenCalledTimes(1);
});

it("takes away what the system shows of this app", async () => {
	await apns.dismissShown();
	expect(mockDismiss).toHaveBeenCalledTimes(1);
});

it("none, asked for while reminders are being set, leaves none", async () => {
	const reminder = (key: string) =>
		({ key, at: new Date(), title: "", body: "", channel: "" }) as never;
	const setting = apns.schedule([reminder("rent"), reminder("gym")]);
	await Promise.all([setting, apns.schedule([])]);
	expect([...mockSet]).toEqual([]);
	await apns.schedule([reminder("rent")]);
	expect([...mockSet]).toEqual(["rent"]);
});
