// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
import { Prisma } from "~prisma";
/** Rows to JSON and back with their Dates, Decimals and BigInts. */
export const pack = (v: unknown): unknown =>
	v instanceof Date ? { $d: v.toISOString() }
	: v instanceof Prisma.Decimal ? { $n: v.toFixed() }
	: typeof v === "bigint" ? { $b: String(v) }
	: v instanceof Uint8Array ? { $u: true }
	: Array.isArray(v) ? v.map(pack)
	: v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pack(x)]))
	: v;
export const unpack = (v: any): any =>
	Array.isArray(v) ? v.map(unpack)
	: v && typeof v === "object"
		? "$d" in v ? new Date(v.$d) : "$n" in v ? new Prisma.Decimal(v.$n) : "$b" in v ? BigInt(v.$b)
		: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unpack(x)]))
	: v;
