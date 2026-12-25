/** The entry of dist/device-server.js. */
import { createDeviceDb } from "@retrospend/device-db";
import { handlers } from "./run";

({ handlers, createDeviceDb }) satisfies typeof import("./bundle");

export { createDeviceDb, handlers };
