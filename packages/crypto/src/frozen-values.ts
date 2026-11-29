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
import { toBase64Url } from "./base64url";
import { bad } from "./errors";
import type { Json, OpenedRecord } from "./format";
import { utf8Bytes } from "./keys";
import { isBytes, KEY_BYTES, type Primitives } from "./primitives";

export const FROZEN_VALUE_SCHEMA_VERSION = 1;
/** Bytes of the keyed hash an id is made from. */
export const FROZEN_VALUE_ID_HASH_BYTES = 32;
/** Longest bookId or frozen key accepted (a real key is about 100 characters). */
const MAX_TEXT_BYTES = 1024;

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

function lengthPrefixed(text: string): Uint8Array {
	const bytes = utf8Bytes(text);
	if (bytes.length === 0 || bytes.length > MAX_TEXT_BYTES) bad();
	const out = new Uint8Array(4 + bytes.length);
	new DataView(out.buffer).setUint32(0, bytes.length, false);
	out.set(bytes, 4);
	return out;
}

/** The record id for a value of `bookId` with frozen key `key`, under the key from `frozenValueIdKey`. */
export function frozenValueId(
	p: Primitives,
	idKey: Uint8Array,
	bookId: string,
	key: string,
): string {
	if (!isBytes(idKey) || idKey.length !== KEY_BYTES) bad();
	const parts = [lengthPrefixed(bookId), lengthPrefixed(key)];
	const message = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
	let at = 0;
	for (const part of parts) {
		message.set(part, at);
		at += part.length;
	}
	return toBase64Url(p.blake2b(message, FROZEN_VALUE_ID_HASH_BYTES, idKey));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDate = (text: unknown): text is string => {
	if (typeof text !== "string" || !DATE.test(text)) return false;
	const at = new Date(`${text}T00:00:00Z`);
	// 2026-02-31 reads as March 3: only a date that prints as itself is one.
	return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text);
};
/** A text the id derivation accepts (`lengthPrefixed`), so a payload that reads is one that can be named. */
const isText = (v: unknown): v is string => {
	if (typeof v !== "string") return false;
	try {
		lengthPrefixed(v);
		return true;
	} catch {
		return false;
	}
};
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
		!isText(r.bookId) ||
		!isText(r.key) ||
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
