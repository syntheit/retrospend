/**
 * The phone's side of the parity test, in the test's own process: a second
 * copy of the server's modules in which the database is a DeviceDb and every
 * `X.sql.ts` is its `X.device.ts` twin. Nothing in it can reach Postgres.
 */
import { globSync } from "node:fs";
import { join } from "node:path";
import type { DeviceDb } from "@retrospend/device-db";
import { vi } from "vitest";
import { REPO_ROOT } from "../uiRules/paths";
import type { Routers } from "./run-route";

/** Every SQL file with a twin, from the repo root. */
export const sqlFiles = (): string[] =>
	globSync("src/server/**/*.sql.ts", { cwd: REPO_ROOT }).sort();
export const twinOf = (sql: string) => sql.replace(/\.sql\.ts$/, ".device.ts");

export interface DeviceSide {
	db: DeviceDb;
	routers: Routers;
}

const refuse = (what: string) => () => {
	throw new Error(`${what} on a phone`);
};

/** Loads the copy. The modules imported before keep their own. */
export async function deviceSide(): Promise<DeviceSide> {
	vi.resetModules();
	for (const sql of sqlFiles())
		vi.doMock(
			join(REPO_ROOT, sql),
			() => import(/* @vite-ignore */ join(REPO_ROOT, twinOf(sql))),
		);
	const { createDeviceDb } = await import("@retrospend/device-db");
	const device = createDeviceDb();
	vi.doMock("~/server/db", async () => {
		const { registerClient } = await import("~/server/db-tx");
		const db = device.client;
		registerClient(db, () => ({
			client: db as never,
			ready: async () => {},
		}));
		return {
			db,
			createUserScopedDb: () => db,
			keystoreDb: {},
			instanceTextKeys: refuse("Instance keys"),
		};
	});
	// Sessions, limits, idempotency and events belong to a request.
	vi.doMock("~/server/api/v1/middleware", async () => {
		const { implement } = await import("@orpc/server");
		const { contract } = await import("@retrospend/api-contract");
		return {
			v1: implement(contract),
			signedIn: (context: { user: unknown }) => context.user,
		};
	});
	vi.doMock("~/server/services/events/notify", () => ({
		notifyEventsCommitted: () => {},
	}));
	vi.doMock("~/server/services/events/outbox", () => ({
		appendEvent: async () => {},
	}));
	// Text is open here: the searches read rows and match in code.
	const { markEpochActive } = await import("~/server/crypto/epoch");
	markEpochActive();
	const { routers } = await import("./routers");
	return { db: device, routers };
}
