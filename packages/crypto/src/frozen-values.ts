// Sealed frozen values (K9 item E, docs/roadmap/slice-sealed-frozen-values.md):
// what an own expense row was first valued at in the book currency, kept in the
// vault so a rate rewrite never moves it. This file is the one owner of
//   - the record id: the same on every device, opaque to the server;
//   - the payload shape and its schema version;
//   - the open-time check that the opened payload is the one asked for.
// The entity number and collection are in vault-entities.ts. Nothing here
// stores or sends anything.
//
// Record id
//   id key  = kdf(AK, subkey 1, "rs.ak.v1")                       (keys.ts)
//   message = u32be(len(bookId)) | bookId | u32be(len(key)) | key   (UTF-8)
//   id      = base64url(BLAKE2b-256(message, key = id key))         (43 characters)
// Each part carries its length, so no two (bookId, key) pairs make one message:
// ("a|b", "c") and ("a", "b|c") differ. The id is a keyed hash, so the server
// cannot recompute it or tell which expense it is about; it can only see that
// the same id came again (the threat model note in docs/security/threat-model.md).
//
// Payload (schema version 1): {bookId, key, minor, approximate, rateDate}, the
// valuer's FreshValue (domain envelope/valuer.ts) plus the book. `key` is the
// valuer's frozen key. The id commits to bookId and key, and the payload says
// them again so a device checks what it opened is what it derived.

import { derivedId, ID_HASH_BYTES, isIdText } from "./derived-ids";
import { bad } from "./errors";
import type { Json, OpenedRecord } from "./format";
import { isIsoDate } from "./payload-checks";
import type { Primitives } from "./primitives";

export const FROZEN_VALUE_SCHEMA_VERSION = 1;
/** Bytes of the keyed hash an id is made from. */
export const FROZEN_VALUE_ID_HASH_BYTES = ID_HASH_BYTES;

export interface FrozenValuePayload {
	bookId: string;
	/** The valuer's frozen key. */
	key: string;
	/** Book-currency integer minor units, as the valuer made them. */
	minor: number;
	approximate: boolean;
	/** Date of the book-currency rate used (YYYY-MM-DD); null when none was needed. */
	rateDate: string | null;
}

/** The record id for a value of `bookId` with frozen key `key`, under the key from `frozenValueIdKey`. */
export function frozenValueId(
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	key: string,
): string {
	return derivedId(p, idKey, [bookId, key]);
}

const FIELDS = ["approximate", "bookId", "key", "minor", "rateDate"];

/** The payload as the record `sealRecord` takes (schema version `FROZEN_VALUE_SCHEMA_VERSION`). `invalid_input` for a payload that would not read back. */
export function frozenValueRecord(payload: FrozenValuePayload): {
	[key: string]: Json;
} {
	if (readPayload(payload) === null) bad();
	return {
		bookId: payload.bookId,
		key: payload.key,
		minor: payload.minor,
		approximate: payload.approximate,
		rateDate: payload.rateDate,
	};
}

/** The one reading of a payload: exactly the five fields, each of its type, nothing else. */
function readPayload(record: unknown): FrozenValuePayload | null {
	if (record === null || typeof record !== "object" || Array.isArray(record)) {
		return null;
	}
	const r = record as Record<string, unknown>;
	const names = Object.keys(r).sort();
	if (names.length !== FIELDS.length || names.some((n, i) => n !== FIELDS[i])) {
		return null;
	}
	if (
		!isIdText(r.bookId) ||
		!isIdText(r.key) ||
		typeof r.minor !== "number" ||
		!Number.isSafeInteger(r.minor) ||
		typeof r.approximate !== "boolean" ||
		!(r.rateDate === null || isIsoDate(r.rateDate))
	) {
		return null;
	}
	return {
		bookId: r.bookId,
		key: r.key,
		minor: r.minor,
		approximate: r.approximate,
		rateDate: r.rateDate,
	};
}

/**
 * The open-time check. `opened` is what `openRecord` returned for the id the
 * caller derived from `expected`; the value is used only when the payload is
 * well formed and its bookId and key equal `expected` exactly (same UTF-16 code
 * units, so byte for byte). Anything else is null: the caller treats the value
 * as missing and never adopts it (fail closed).
 */
export function readFrozenValue(
	opened: OpenedRecord,
	expected: { bookId: string; key: string },
): FrozenValuePayload | null {
	if (opened.schemaVersion !== FROZEN_VALUE_SCHEMA_VERSION) return null;
	const payload = readPayload(opened.record);
	if (payload === null) return null;
	if (payload.bookId !== expected.bookId || payload.key !== expected.key) {
		return null;
	}
	return payload;
}
