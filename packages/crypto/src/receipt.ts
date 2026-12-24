// The receipt of a protection period that was turned off on purpose.
//
// Turning protection on makes a random secret, the period, which every head
// record of that vault carries sealed. Only this account's devices ever know
// it, so whoever can name a tag under it has opened that vault:
//
//   tag = base64url(BLAKE2b-256(message, key = the period's 32 bytes))
//   message = the parts [user id, "turned-off", head version], framed as in
//             derived-ids.ts; the version is written in decimal digits
//
// The phone that turns protection off leaves {head, tag} with the server. A
// phone that still holds the period then tells a vault that ended from an older
// one served again (packages/device-sync, period.ts). The label keeps a tag
// apart from anything else ever hashed under the same secret.
import { derivedId } from "./derived-ids";
import { bad } from "./errors";
import { KEY_BYTES, type Primitives } from "./primitives";

export const PERIOD_BYTES = KEY_BYTES;
const LABEL = "turned-off";

/** The tag of the period that ended at `head`. `invalid_input` for a wrong secret, an empty user id or a version no vault gives. */
export function receiptTag(
	p: Primitives,
	period: Uint8Array,
	userId: string,
	head: number,
): string {
	if (!Number.isSafeInteger(head) || head < 1) bad();
	return derivedId(p, period, [userId, LABEL, String(head)]);
}
