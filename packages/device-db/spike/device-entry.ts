// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import "./shims/globals";
import { stats } from "../src/client";
import { rawSeen } from "../src/raw";
import { routers } from "./entry";
import { unpack } from "./pack";
import { runnerOf, type Entry } from "./runner";
import { scenario } from "./scenario";
import { device } from "./shims/db";

/** Loads a recording's rows into the memory client and answers the same calls. */
export async function load(rec: any) {
	for (const [model, rows] of Object.entries(rec.rows)) device.load(model, unpack(rows));
}
export async function replay(rec: any, zone: string, home: string) {
	const at = performance.now();
	for (const [model, rows] of Object.entries(rec.rows)) device.load(model, unpack(rows));
	const loadMs = performance.now() - at;
	const db = device.db;
	const context = {
		user: { db, timeZone: zone, principal: { kind: "mobile", userId: rec.userId, role: "USER", scopes: [], sessionScopes: [], tokenId: "t", expiresAt: null, clientId: null, protected: false } },
	};
	const log: Entry[] = [];
	const call = runnerOf(routers, context, log);
	await scenario(call, home, () => (db as any).budgetBook.deleteMany({ where: { createdById: rec.userId } }));
	return { log, loadMs, raw: [...rawSeen], calls: stats.calls, models: [...stats.models] };
}
export async function timed(rec: any, zone: string, routes: [string, unknown][], n: number) {
	const context = { user: { db: device.db, timeZone: zone, principal: { kind: "mobile", userId: rec.userId, role: "USER" } } };
	const out: Record<string, number[]> = {};
	for (const [r, i] of routes) {
		out[r] = [];
		for (let k = 0; k < n; k++) {
			const log: Entry[] = [];
			await runnerOf(routers, context, log)(r, i);
			out[r].push(Math.round((log[0] as Entry).ms));
		}
	}
	return out;
}
