/**
 * The one rule for what several deliveries of a sealed record id mean, shared
 * by every reader of a sealed set (frozen-sealed.ts, close-sealed.ts): a pull
 * that brings the same record twice is one record, and two different records
 * under one id are ambiguous, so a reader counts neither.
 */
import {
	canonicalJson,
	type Json,
	type OpenedRecord,
} from "@retrospend/crypto";

export interface SealedRecord {
	recordId: string;
	opened: OpenedRecord;
}

/**
 * The records with byte-identical deliveries of one record id folded into one
 * (same id, same schema version, same payload, key order ignored). Different
 * records under one id stay separate: the caller finds them ambiguous.
 */
export function distinctRecords<R extends SealedRecord>(
	records: ReadonlyArray<R>,
): R[] {
	const seen = new Set<string>();
	const out: R[] = [];
	for (const r of records) {
		let key: string | null = null;
		try {
			key = `${r.recordId}|${r.opened.schemaVersion}|${canonicalJson(r.opened.record as Json)}`;
		} catch {
			// A payload JSON cannot hold exactly is never a copy of anything.
		}
		if (key !== null) {
			if (seen.has(key)) continue;
			seen.add(key);
		}
		out.push(r);
	}
	return out;
}
