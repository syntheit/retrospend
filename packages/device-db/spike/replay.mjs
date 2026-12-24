// Runs the bundle in a bare context (no process, Buffer, require or fetch) and compares each answer with the recording.
import fs from "node:fs";
import vm from "node:vm";
const [, , bundle, recFile] = process.argv;
const CLOCK = Date.parse("2026-10-15T15:00:00Z");
const text = fs.readFileSync(recFile, "utf8");
const missing = new Set();
const ctx = vm.createContext({ console, setTimeout, clearTimeout, performance, TextEncoder, TextDecoder, URL, URLSearchParams, Headers, Blob, File, AbortController, crypto: { getRandomValues: (a) => crypto.getRandomValues(a) } });
vm.runInContext(`{ const D = Date; globalThis.Date = class extends D { constructor(...a) { a.length ? super(...a) : super(${CLOCK}); } static now() { return ${CLOCK}; } }; }`, ctx);
vm.runInContext(`globalThis.SEED_START = ${Number(process.env.SEED_START ?? 0)}`, ctx);
const t0 = performance.now();
vm.runInContext(fs.readFileSync(bundle, "utf8").replace(/^"use strict";/, ""), ctx, { filename: "device.js" });
const evalMs = performance.now() - t0;
ctx.text = text;
const rec = vm.runInContext("globalThis.rec = JSON.parse(text)", ctx);
if (process.env.TIMEONLY) {
	const m0 = process.memoryUsage().heapUsed, a = performance.now();
	await vm.runInContext("device.load(rec)", ctx);
	console.log("eval", evalMs.toFixed(0), "load", (performance.now() - a).toFixed(0));
	const routes = process.env.ONE ? [[process.env.ONE, undefined], [process.env.ONE, undefined], [process.env.ONE, undefined]] : [["budget.month", {}], ["figures.glance"], ["accounts.summary"], ["accounts.list"], ["accounts.netWorth", {}], ["expenses.list", { limit: 50 }], ["expenses.list", { limit: 50, filter: "range=all" }], ["expenses.list", { limit: 50, filter: "range=all&q=row" }], ["figures.insightsSummary", { from: "2026-09-01", to: "2026-10-15", compare: "true" }], ["needsYou.list", {}], ["expenses.previewCreate", { title: "x", amount: "5", currency: "USD", date: "2026-10-14" }], ["budget.year", {}]];
	for (const r of routes) console.log(r[0], JSON.stringify(Object.values(await vm.runInContext(`device.timed(rec, ${JSON.stringify(rec.profile.timeZone)}, ${JSON.stringify([r])}, 4)`, ctx))[0]));
	process.exit(0);
}
const res = await vm.runInContext(`device.replay(rec, ${JSON.stringify(rec.profile.timeZone)}, ${JSON.stringify(rec.profile.home)})`, ctx);
if (process.env.SOLO) {
	for (const e of res.log) if (e.error) console.log(e.route, e.error.code, e.error.message.slice(0, 220), ["TypeError", "ReferenceError", "DeviceDbUnsupported", "Error"].includes(e.error.code) || !/^[a-z_]+$/i.test(e.error.code) ? e.stack.split("\n").slice(1, 5).map((l) => l.trim().slice(0, 60)).join(" | ") : "");
	console.log("calls", res.log.length); process.exit(0);
}
// Ids made by a server or a device differ: each is numbered as it first shows, unless the rows already had it.
const known = new Set(text.match(/[0-9a-z]{25}|[0-9a-f]{8}-[0-9a-f-]{27}/g));
const seen = JSON.stringify(rec.rows);
function normal(log) {
	const ids = new Map();
	const tok = (s) => {
		const [data, sig] = s.split(".");
		try { const p = JSON.parse(Buffer.from(data, "base64url").toString()); return sig ? walk(p) : s; } catch { return s; }
	};
	const walk = (v) => {
		if (typeof v === "string") {
			if (v.startsWith("{")) try { return { json: walk(JSON.parse(v)) }; } catch {}
			if (/^[\w-]{40,}\.[0-9a-f]{64}$/.test(v)) return { token: tok(v) };
			return v.replace(/\bc[0-9a-z]{24}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, (id) => {
				if (seen.includes(id) || id.startsWith("00000000-") || id.startsWith("5eed")) return id;
				if (!ids.has(id)) ids.set(id, `new#${ids.size}`);
				return ids.get(id);
			});
		}
		if (Array.isArray(v)) return v.map(walk);
		if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, k === "sig" ? "sig" : walk(v[k])]));
		return v;
	};
	return log.map((e) => ({ route: e.route, input: walk(e.input), out: walk(e.error ? { error: e.error } : { body: e.body }), ms: e.ms, stack: e.stack }));
}
const diffs = (a, b, path = "", out = []) => {
	if (out.length > 6) return out;
	if (a && b && typeof a === "object" && typeof b === "object") {
		for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diffs(a[k], b[k], `${path}.${k}`, out);
	} else if (a !== b) out.push(`${path}: pg ${JSON.stringify(a)?.slice(0, 160)} | device ${JSON.stringify(b)?.slice(0, 160)}`);
	return out;
};
const A = normal(rec.log), B = normal(JSON.parse(JSON.stringify(res.log)));
const canon = (v) => Array.isArray(v) ? v.map(canon).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, canon(x)])) : v;
let ties = 0;
let bad = 0; const by = {};
for (let i = 0; i < Math.max(A.length, B.length); i++) {
	let d = diffs(A[i]?.out, B[i]?.out);
	if (d.length && !diffs(canon(A[i]?.out), canon(B[i]?.out)).length) { ties++; console.log(`#${i} ${A[i].route}: same rows, other order: ${d[0].slice(0, 200)}`); d = []; }
	const r = (by[A[i]?.route] ??= { equal: 0, differ: 0, errors: 0, pg: 0, dev: 0 });
	r.pg += A[i]?.ms ?? 0; r.dev += B[i]?.ms ?? 0;
	if (A[i]?.out.error) r.errors++;
	if (A[i]?.route !== B[i]?.route) { console.log("ORDER", i, A[i]?.route, B[i]?.route); break; }
	if (d.length) { r.differ++; if (bad++ < Number(process.env.MAX ?? 12)) console.log(`\n#${i} ${A[i].route} ${JSON.stringify(A[i].input)?.slice(0, 160)}\n  ${d.join("\n  ")}${B[i].out.error && process.env.STACK ? `\n${B[i].stack?.split("\n").slice(0, 6).map((l) => l.slice(0, 200)).join("\n")}` : ""}`); }
	else r.equal++;
}
console.log("\n", rec.name, "calls", A.length, "equal", A.length - bad, "differ", bad, "order only", ties, "eval ms", evalMs.toFixed(0), "load ms", res.loadMs.toFixed(0), "prisma calls", res.calls);
if (process.env.TABLE) for (const [k, v] of Object.entries(by)) console.log(k.padEnd(32), `equal ${v.equal} differ ${v.differ} refused-on-both ${v.errors} pg ${v.pg.toFixed(0)}ms device ${v.dev.toFixed(0)}ms`);
if (process.env.RAW) console.log(res.raw, res.models.sort().join(" "));
if (process.env.TIME) console.log(JSON.stringify(await vm.runInContext(`device.timed(rec, ${JSON.stringify(rec.profile.timeZone)}, [["budget.month",{}],["figures.glance",undefined],["accounts.summary",undefined],["expenses.list",{limit:50}],["figures.insightsSummary",{}]], 5)`, ctx)));
