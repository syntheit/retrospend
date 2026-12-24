import { apns } from "./apns.ios";

const mockUnregister = jest.fn(async () => undefined);
const mockToken = jest.fn(async () => ({ data: "ab" }));
jest.mock("expo-notifications", () => ({
	setNotificationHandler: () => undefined,
	unregisterForNotificationsAsync: () => mockUnregister(),
	getDevicePushTokenAsync: () => mockToken(),
}));

it("unregisters this phone with APNs, and asks the system anew for the token after it", async () => {
	await apns.unregister();
	expect(mockUnregister).toHaveBeenCalledTimes(1);
	// The native call registers with APNs again each time it is made.
	expect(await apns.deviceToken()).toBe("ab");
	expect(mockToken).toHaveBeenCalledTimes(1);
});
