// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { byKeyDesc } from "~/server/services/expense-list/search";
import { allKeys } from "../../src/expense-list-query";
export const scanKeys = async (db: any, k: any, scan: any) =>
	(await allKeys(db, k)).filter((r) => !scan.after || byKeyDesc(r, scan.after) > 0);
export const scanAny = async (db: any, k: any) => (await allKeys(db, k)).length > 0;
