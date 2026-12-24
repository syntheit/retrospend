/** The entry of dist/device-server.js. */
import { createDeviceDb as createRows } from "../../device-db/src/client";
import { handlers } from "./run";
import type { DeviceRows } from "./types";

/** packages/device-db still has its first names; once it gives the frozen DeviceDb this passes it on. */
function createDeviceDb(): DeviceRows {
	const { db, load } = createRows();
	return {
		client: db,
		load(rows) {
			for (const { table, row } of rows) load(table, [row]);
		},
	};
}

({ handlers, createDeviceDb }) satisfies typeof import("./bundle");

export { createDeviceDb, handlers };
