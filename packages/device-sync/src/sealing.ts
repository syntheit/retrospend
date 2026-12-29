// One sealing of a record, and what whoever sealed it had seen of the record
// before. Every version of a record names the ones its content was made from,
// each as `<version>:<print>` (crypto vault-record.ts), the newest first. So a
// phone that held one of them can look whether it was known to whoever wrote
// what is there now.
//
// A print costs about as much as reading the row once more, so the pair of a
// record's own version is worked out only when somebody asks: when the copy a
// phone holds stops being the version the server has. A pull, a look at the
// whole vault and a start print nothing.
import { type Primitives, recordPrint } from "@retrospend/crypto";
import type { Held } from "./held";
import type { Payload } from "./records";

export interface Sealing {
	/** Its name (records.ts, `sealOf`); empty for one without a nonce, and where the server has no record. */
	name: string;
	/** The versions its writer had seen, as pairs, the newest first. Empty of one nobody could read, and of a head. */
	seen: readonly string[];
}

/** Of a record the server does not have, and of rows that never were in a vault. */
export const NO_SEALING: Sealing = { name: "", seen: [] };

/** One version of a record, and a print of what it says. */
export const pairOf = (
	p: Primitives,
	version: number,
	payload: Payload,
): string => `${version}:${recordPrint(p, payload)}`;

/**
 * The sealing this phone's copy is from, its own version among what was seen;
 * null without a copy. Made for good as soon as the copy is not the server's
 * version any more (`own`), and never lost then. A head has no such list.
 */
export function copyOf(
	p: Primitives,
	held: Held | undefined,
	{ isHead = false }: { isHead?: boolean } = {},
): Sealing | null {
	if (!held?.p) return null;
	const { own, seal, s, theirs } = held;
	if (own) return own;
	const { name, seen } = seal;
	return {
		name,
		seen: isHead ? [] : [pairOf(p, s, theirs ?? held.p), ...seen],
	};
}

/** The name of the sealing this phone's copy is from. */
export const nameOfCopy = ({ own, seal }: Pick<Held, "own" | "seal">): string =>
	(own ?? seal).name;

/** Whether this phone's copy says exactly what the server has, also when nobody can open that any more: it is of the same sealing. */
export const isOfServers = ({ own, seal }: Pick<Held, "own" | "seal">) =>
	own === null || (own.name !== "" && own.name === seal.name);
