/**
 * One run at a time (run.ts queues them), so the store is a plain variable, put
 * back when the work settles.
 */
export class AsyncLocalStorage<T> {
	private store: T | undefined;

	getStore(): T | undefined {
		return this.store;
	}

	run<R>(store: T | undefined, work: () => R): R {
		const before = this.store;
		const back = () => {
			this.store = before;
		};
		this.store = store;
		let out: R;
		try {
			out = work();
		} catch (error) {
			back();
			throw error;
		}
		if (out instanceof Promise) return out.finally(back) as R;
		back();
		return out;
	}

	exit<R>(work: () => R): R {
		return this.run(undefined, work);
	}
}
