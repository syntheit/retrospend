// The key set a phone made itself, as it remembers it. A phone turns protection
// on only with such a set. Any other one may have been made by whoever runs the
// server, or on a page of theirs, with a password they saw typed: everything the
// phone sealed would then open for them. So only the flow that makes the keys
// writes this record (enable-flow.ts), never an answer of the server.
//
// The public key names the set. A server knows it and can answer it, but not
// with an account key that opens the private key behind it, and keys are only
// opened after that was checked (open-keys.ts). The date is what the keys route
// says of a set before a password is typed, so a screen can tell already.
import { fromBase64Url } from "../base64url";
import { KEY_BYTES } from "../primitives";
import { sameBytes } from "./flow";
import type { AccountKeys } from "./open-keys";

export type MadeSet = {
	/** base64url */
	publicKey: string;
	/** When the set was made, as the server says it. */
	createdAt: string;
};

/** The record back from its text; null for anything this did not write. */
export function readMadeSet(text: string | null): MadeSet | null {
	try {
		const { publicKey, createdAt } = JSON.parse(text ?? "null") as MadeSet;
		const isKey = fromBase64Url(publicKey)?.length === KEY_BYTES;
		return isKey && typeof createdAt === "string"
			? { publicKey, createdAt }
			: null;
	} catch {
		return null;
	}
}

/** Whether a set of this date may be the one this phone made. Only for what a screen offers. */
export const isDateOf = (made: MadeSet | null, createdAt: unknown): boolean =>
	made !== null &&
	typeof createdAt === "string" &&
	Date.parse(made.createdAt) === Date.parse(createdAt);

/** Whether these opened keys are the ones this phone made. */
export function isMadeHere(
	made: MadeSet | null,
	keys: Pick<AccountKeys, "publicKey" | "createdAt">,
): boolean {
	const mine = fromBase64Url(made?.publicKey ?? "");
	return (
		mine?.length === KEY_BYTES &&
		sameBytes(mine, keys.publicKey) &&
		isDateOf(made, keys.createdAt)
	);
}
