// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** The same "random" ids on both sides, so answers sorted by a fresh id compare exactly. */
// A second recording in one process starts where the first ended.
let call = Number((globalThis as any).SEED_START ?? 0);
let n = 0;
export const nextCall = () => { call++; n = 0; };
export function seededUUID(): string {
	let h = (call * 7919 + n++ * 104729 + 12345) >>> 0;
	const hex = Array.from({ length: 24 }, () => { h = (Math.imul(h ^ (h >>> 13), 1103515245) + 12345) >>> 0; return ((h >>> 16) & 15).toString(16); }).join("");
	return `5eed${hex.slice(0, 4)}-${hex.slice(4, 8)}-4${hex.slice(8, 11)}-8${hex.slice(11, 14)}-${String(call).padStart(4, "0")}${String(n).padStart(4, "0")}${hex.slice(14, 18)}`;
}
export const isSeeding = () => call > 0;
