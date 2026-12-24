// TEMPORARY: the phone's next step deletes this file
// (docs/roadmap/e2ee-signin-plan.md, the phone slice).
//
// The shared core no longer returns or sends typed text: signInSecretFor
// answers a secret or `old`, and enable signs in again with the secret. Until
// the phone's screens know `old`, this keeps the app doing what it did. Every
// place in apps/mobile where typed text can still leave is here.
import {
	type DeviceRecords,
	type EnableCallbacks,
	type FlowPorts,
	type Kdf,
	KeyFlowError,
	lookupKdf,
	type PasswordUnlock,
	signInSecretFor,
} from "@retrospend/crypto/client";

/** Which route a lookup asks: prelogin (may say "no keys" with a null kdf) or the keys route. */
export type LookupRoute = "prelogin" | "keys";

type Ports = Pick<FlowPorts, "primitives" | "paint" | "lookup"> & {
	route: LookupRoute;
	keys: DeviceRecords["keys"];
};

/** Any value counts, as it did when the record was a "1". */
async function recorded(ports: Ports): Promise<boolean> {
	try {
		return (await ports.keys.get()) !== null;
	} catch {
		throw new KeyFlowError("unreadable");
	}
}

async function mark(ports: Ports): Promise<void> {
	try {
		await ports.keys.set("1");
	} catch {
		throw new KeyFlowError("unreadable");
	}
}

async function askKdf(ports: Ports): Promise<Kdf | null> {
	if (ports.route === "keys") return lookupKdf(ports);
	const answer = await ports.lookup();
	if (answer.missing) return null;
	if ((answer.body as { kdf?: unknown } | null)?.kdf === null) return null;
	return lookupKdf({ lookup: async () => answer });
}

/** The text to send as the password: the derived secret, or what was typed when the server names no kdf. */
export async function secretOrTyped(
	ports: Ports,
	password: string,
	keep?: (unlock: PasswordUnlock) => void,
): Promise<string> {
	if (password === "") return password;
	const wasKeyed = await recorded(ports);
	const kdf = await askKdf(ports);
	if (kdf === null) {
		if (wasKeyed) throw new KeyFlowError("downgrade");
		return password;
	}
	let unlock: PasswordUnlock | undefined;
	const answer = await signInSecretFor(
		{
			...ports,
			prelogin: async () => ({ body: { kdf } }),
			records: {
				seen: { has: async () => false, set: async () => undefined },
				keys: ports.keys,
			},
		},
		password,
		(made) => {
			unlock = made;
		},
	);
	if (answer.form !== "secret" || !unlock) throw new KeyFlowError("failed");
	try {
		await mark(ports);
	} catch (error) {
		unlock.wipe();
		throw error;
	}
	if (keep) keep(unlock);
	else unlock.wipe();
	return answer.secret;
}

/** Whether the account is keyed as far as this phone knows: the record, or the server's answer. */
export async function keyedForNow(ports: Ports): Promise<boolean> {
	if (await recorded(ports)) return true;
	if ((await askKdf(ports)) === null) return false;
	await mark(ports);
	return true;
}

/**
 * The enable callbacks for a session that signs in with typed text and derives
 * by itself: `make` gets the text of the save that is running.
 */
export function withTyped(
	make: (typed: () => string) => EnableCallbacks,
): EnableCallbacks {
	let typed = "";
	const callbacks = make(() => typed);
	return {
		makeKeys: callbacks.makeKeys,
		save: async (draft, input) => {
			typed = input.password;
			try {
				await callbacks.save(draft, input);
			} finally {
				typed = "";
			}
		},
	};
}
