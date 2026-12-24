/** What stands in for the exports of a `never` module (aliases.ts): each throws when it is used. */
const refuse = (what: string): never => {
	throw new Error(`${what} never runs on a device`);
};

/** A function or a class. `x instanceof` it is false, so an error check over a server-only error still works. */
export const neverFunction = (what: string) =>
	function never() {
		refuse(what);
	};

/** A constant: any read of it throws. */
export const neverValue = (what: string) =>
	new Proxy({}, { get: () => refuse(what), ownKeys: () => refuse(what) });
