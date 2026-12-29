// Whether what a turn-on uploaded is still in the vault, when the feed does not
// show it. The feed can't say: it holds every write back while an older
// transaction is open anywhere on the server. A write is held against the
// records as they are, so the server is asked with one that it can never take:
// it stores nothing of that and names the ids that stand in its way.
//
// One record of each upload is enough. An upload is stored whole, and before
// protection is on nothing takes records away but an emptying, which takes all
// of them. So when one is not named, the vault was emptied after its upload.
import type { VaultWriteDto } from "@retrospend/api-contract/vault";
import {
	decodeSealed,
	encodeSealed,
	type Primitives,
	toBase64Url,
} from "@retrospend/crypto";
import type { Host } from "./types";

/** The highest base the contract has. No record gets there. */
const NEVER = 2 ** 31 - 2;

/**
 * Other bytes than the ones that are stored, or the server would take the write
 * for the one it has. They open under no key: nothing is sealed for this, as a
 * record that opens could be served in the place of a real one.
 */
function spoiled(write: VaultWriteDto): VaultWriteDto {
	const bytes = decodeSealed(write.ciphertext as string);
	const last = bytes.length - 1;
	bytes[last] = (bytes[last] as number) ^ 1;
	return { ...write, ciphertext: encodeSealed(bytes) };
}

/** `uploads`: a write of each upload the server answered, all with base 0. True only when the server says that one of them is gone; any other answer proves nothing. */
export async function isGone(
	{ vault, crypto: p }: { vault: Host["vault"]; crypto: Primitives },
	uploads: readonly VaultWriteDto[],
): Promise<boolean> {
	const asked = uploads.map(spoiled);
	const [some] = asked;
	if (!some) return false;
	const never = toBase64Url(p.randomBytes(16));
	try {
		await vault.writes({
			writes: [...asked, { ...some, id: never, baseVersion: NEVER }],
		});
		return false;
	} catch (error) {
		const { data } = (error ?? {}) as { data?: { conflictIds?: unknown } };
		const named: unknown = data?.conflictIds;
		if (!Array.isArray(named) || !named.includes(never)) return false;
		return asked.some(({ id }) => !named.includes(id));
	}
}
