// Which features a protected account's phone cannot use: the router's own
// answer, so a screen never keeps a list or a rule of its own.
import type * as DeviceServer from "@retrospend/device-server";

/** Read only when asked: an account without protection never loads the router. */
const router = (): typeof DeviceServer => require("@retrospend/device-server");

export const lockedRoute = (route: string): boolean =>
	router().isLocked(route.split("."));
