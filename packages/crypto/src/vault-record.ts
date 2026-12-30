// What a record of a protected account says beside its content, and what of it
// is the content (packages/device-sync, records.ts, has the payloads):
//
//   era    = the first 8 of the 32 bytes BLAKE2b-256(["records"], key = the
//            period's 32 bytes), as base64url: 11 characters
//   print  = the first 8 characters of rowPrint(["record"], content)
//   content = the payload without exactly the names of NOT_CONTENT
//
//   seen   = ["<version>:<print>", ...], the versions of the record that whoever
//            sealed it had seen: 1 to 32, left out when there are none
//   about  = an object, at most 512 characters as canonicalJson: what a later
//            app says of a record. No app of this schema writes it, and each
//            carries it on
//
// `era` and `seen` are in every record but the head, which has none of the three.
//
// Every version of a record names earlier ones by their prints, and a device
// compares those with its own. So two apps have to print one content alike: the
// list of names belongs to the schema and never changes under it. An app that
// needs one more word on a record puts it into `about`, or raises the schema.
//
// A reader checks the form of `seen` and nothing else of it, neither the order
// nor repeats, so a later app may keep other versions than this one does. What
// has another form was sealed by a device in a way this one does not know: a
// newer app's, and never damage.
import { toBase64Url } from "./base64url";
import { partsHash } from "./derived-ids";
import { canonicalJson, type Json } from "./format";
import type { Primitives } from "./primitives";
import { rowPrint } from "./row-digest";

/** The form of a record's payload, sealed with it. A higher one is a newer app's. */
export const RECORD_SCHEMA_VERSION = 2;

/** What a payload of this schema says of itself, and not of the row: how it got there, what is asked about it, and what its writer had seen. */
export const NOT_CONTENT = [
	"mended",
	"check",
	"checked",
	"era",
	"seen",
	"about",
] as const;

const PRINT_CHARS = 8;
const ERA_BYTES = 8;
/** Most versions a record names. */
export const MOST_SEEN = 32;
const ABOUT_CHARS = 512;

/** 8 bytes as base64url, in the one form that decodes and encodes to itself. */
const ERA = /^[A-Za-z0-9_-]{10}[AEIMQUYcgkosw048]$/;
const PAIR = /^([1-9][0-9]{0,15}):[A-Za-z0-9_-]{8}$/;

export const isEra = (value: unknown): value is string =>
	typeof value === "string" && ERA.test(value);
/** Whether a list of versions has the form a record may carry; an empty one is left out instead. */
export const isSeen = (value: unknown): value is string[] =>
	Array.isArray(value) &&
	value.length >= 1 &&
	value.length <= MOST_SEEN &&
	value.every(
		(pair) =>
			typeof pair === "string" &&
			Number.isSafeInteger(Number(PAIR.exec(pair)?.[1])),
	);
export const isAbout = (value: unknown): value is { [name: string]: Json } =>
	value !== null &&
	typeof value === "object" &&
	!Array.isArray(value) &&
	canonicalJson(value as Json).length <= ABOUT_CHARS;

/** The print of a record's content, 8 characters: 48 bits, as a server can only show a content that a device sealed, never make one. */
export function recordPrint(
	p: Primitives,
	payload: { readonly [name: string]: Json },
): string {
	const content = { ...payload };
	for (const name of NOT_CONTENT) delete content[name];
	return rowPrint(p, ["record"], content).slice(0, PRINT_CHARS);
}

/** The label every record of a protection period carries, 11 characters. It says nothing of the period's secret. `invalid_input` for a secret of another length. */
export const periodLabel = (p: Primitives, period: Uint8Array): string =>
	toBase64Url(partsHash(p, period, ["records"]).subarray(0, ERA_BYTES));
