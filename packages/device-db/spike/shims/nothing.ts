// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
module.exports = new Proxy({}, { get: (_t, k) => (k === "__esModule" ? true : k === "then" ? undefined : function cut() { throw new Error(`Server only on a device: ${String(k)}`); }) });
