import * as Notifications from "expo-notifications";
import { apns } from "./apns.ios";

jest.mock("expo-notifications", () => ({
	setNotificationHandler: jest.fn(),
	unregisterForNotificationsAsync: jest.fn(async () => undefined),
	getDevicePushTokenAsync: jest.fn(async () => ({ data: "ab" })),
}));

it("unregisters this phone with APNs, and asks the system anew for the token after it", async () => {
	await apns.unregister();
	expect(Notifications.unregisterForNotificationsAsync).toHaveBeenCalledTimes(
		1,
	);
	// The native call registers with APNs again each time it is made.
	expect(await apns.deviceToken()).toBe("ab");
	expect(Notifications.getDevicePushTokenAsync).toHaveBeenCalledTimes(1);
});
