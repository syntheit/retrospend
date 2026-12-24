/** What dist/device-server.js exports. entry.ts, which it is built from, is checked against this. */
import type { DeviceRows, Handlers } from "./types";

export const handlers: Handlers;
/** Made here, not by the app, so rows and handlers share one Decimal and one set of database errors. */
export function createDeviceDb(): DeviceRows;
