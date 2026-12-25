/** The digest of a set of sealed-class rows, as the phone computes it (crypto row-digest.ts). */
import { setImmediate } from "node:timers/promises";
import {
	recordKey,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { rowPrint, rowsDigest } from "@retrospend/crypto";
import { primitives } from "../protection-keys/recovery-digest";

/** Hashing a large account takes seconds: every other request gets a turn after this many rows. */
const ROWS_A_TURN = 500;

export async function digestOf(
	records: readonly WireRecord[],
): Promise<string> {
	const p = await primitives();
	const prints: ReturnType<typeof rowPrint>[] = [];
	for (const [i, record] of records.entries()) {
		if (i > 0 && i % ROWS_A_TURN === 0) await setImmediate();
		prints.push(rowPrint(p, recordKey(record), record.row));
	}
	return rowsDigest(p, prints);
}
