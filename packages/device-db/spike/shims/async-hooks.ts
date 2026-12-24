// @ts-nocheck: throwaway spike code (docs/roadmap/e2ee-plan-2026-12-24.md).
/** One call at a time runs on a device, so the store is a plain variable restored when the work settles. */
export class AsyncLocalStorage<T> {
	private store: T | undefined;
	getStore() { return this.store; }
	run<R>(store: T, fn: () => R): R {
		const before = this.store;
		this.store = store;
		let out: any;
		try { out = fn(); } catch (e) { this.store = before; throw e; }
		if (out && typeof out.then === "function")
			return out.then((v: unknown) => { this.store = before; return v; }, (e: unknown) => { this.store = before; throw e; });
		this.store = before;
		return out;
	}
	exit<R>(fn: () => R): R { return this.run(undefined as T, fn); }
}
