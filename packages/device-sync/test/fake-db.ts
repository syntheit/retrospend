/** The phone's database as the app gives it to this package, and a stored row as it carries one. */
import * as deviceDb from "@retrospend/device-db";
import type { FullRow } from "../src/types";

export { createDeviceDb as newDeviceDb } from "../../device-server/src/device-db";

export const fullRow = (table: string, row: deviceDb.Row): FullRow["row"] =>
	deviceDb.fullRow(table, row).row;
