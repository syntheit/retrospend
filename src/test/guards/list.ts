// The guards that matter most, by area (./list). Each was seen to turn its
// tests red. To add one: the exact text of the guard, what stands there without
// it (nothing, or the same line with the check gone), and the test that must
// notice; then `pnpm test:guards --only <id>`. A layer that another guard covers
// cannot go red alone: name both (`also`), or leave it out. JSON, because the
// scans of the sources would take this code for the app's own.
import database from "./list/database.json";
import device from "./list/device.json";
import phone from "./list/phone.json";
import server from "./list/server.json";
import type { Guard } from "./runner";

export const GUARDS: readonly Guard[] = [
	...phone,
	...device,
	...server,
	...database,
];
