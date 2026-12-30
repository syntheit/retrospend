// Whether a record is still in the vault, when the feed does not show it. The feed
// can't say: it holds every write back while an older transaction is open anywhere
// on the server. A write is held against the records as they are, so the server is
// asked with one that it can never take: it stores nothing of that and names the
// ids that stand in its way.
//
// Two ask. A turn-on asks for one record of each of its uploads: an upload is
// stored whole, and before protection is on nothing takes records away but an
// emptying, which takes all of them (upload.ts). And a phone in a vault without a
// head asks for the head, before it says that it is gone (mend.ts).
import type { VaultWriteDto } from "@retrospend/api-contract/vault";
import {
	ALGORITHM_XCHACHA20_POLY1305,
	encodeSealed,
	FORMAT_VERSION,
	HEADER_BYTES,
	NONCE_AT,
	PAD_BUCKET_BYTES,
	TAG_BYTES,
	toBase64Url,
} from "@retrospend/crypto";
import type { Host } from "./types";

/** Where a record is. */
export type Place = Pick<VaultWriteDto, "id" | "entity" | "collectionId">;

/** The highest base the contract has. No record gets there. */
const NEVER = 2 ** 31 - 2;

/**
 * Bytes nobody sealed, in the shape the server takes for a record, so it asks
 * itself what is there and not what these are. They open under no key. A real
 * record would do as well, but the server could serve that one in the place of
 * another, before the person said a word; nor may it be one with a bit changed, as
 * a server can change it back.
 */
function noise({ crypto: p, keys }: Pick<Host, "crypto" | "keys">): string {
	const bytes = p.randomBytes(HEADER_BYTES + PAD_BUCKET_BYTES + TAG_BYTES);
	bytes[0] = FORMAT_VERSION;
	bytes[1] = ALGORITHM_XCHACHA20_POLY1305;
	const { keyId } = keys()?.sealWith ?? {};
	if (keyId) bytes.set(keyId.subarray(0, NONCE_AT - 2), 2);
	return encodeSealed(bytes);
}

/** True only when the server says that one of these is gone; any other answer proves nothing. */
export async function isGone(
	host: Pick<Host, "vault" | "crypto" | "keys">,
	places: readonly Place[],
): Promise<boolean> {
	const [some] = places;
	if (!some) return false;
	const never = toBase64Url(host.crypto.randomBytes(16));
	const ask = ({ id, entity, collectionId }: Place, baseVersion: number) => ({
		...{ id, entity, collectionId, baseVersion },
		ciphertext: noise(host),
	});
	try {
		await host.vault.writes({
			writes: [
				...places.map((place) => ask(place, 0)),
				ask({ ...some, id: never }, NEVER),
			],
		});
		return false;
	} catch (error) {
		const { data } = (error ?? {}) as { data?: { conflictIds?: unknown } };
		const named: unknown = data?.conflictIds;
		if (!Array.isArray(named) || !named.includes(never)) return false;
		return places.some(({ id }) => !named.includes(id));
	}
}
