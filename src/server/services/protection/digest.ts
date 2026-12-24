/** The digest of a set of sealed-class rows, as the phone computes it (crypto row-digest.ts). */
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { primitives } from "../protection-keys/recovery-digest";

export async function digestOf(
	records: readonly WireRecord[],
): Promise<string> {
	const p = await primitives();
	return rowsDigest(
		p,
		records.map((record) => rowPrint(p, recordKey(record), record.row)),
	);
}
