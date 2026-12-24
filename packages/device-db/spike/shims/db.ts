// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { registerClient } from "~/server/db-tx";
import { createDeviceDb } from "../../src/client";
import { markEpochActive } from "~/server/crypto/epoch";
// The search paths for text SQL cannot match: plain model reads, folded in code.
markEpochActive();
export const device = createDeviceDb();
export const db = device.db as any;
registerClient(db, () => ({ client: db, ready: async () => {} }));
export const createUserScopedDb = () => db;
export const keystoreDb = db;
export const instanceTextKeys = () => { throw new Error("No instance keys on a device"); };
