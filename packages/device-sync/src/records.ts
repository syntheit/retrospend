// A record is one full database row, or its deletion, sealed under a place of
// its own:
//
//   row       {table, row: {every column}, times: {row, <group>: <last change>}}
//   deletion  {table, id, deleted: true, times}, of a leg with its accountId
//   given up  {deleted: true, givenUp: true, mended}: a record nobody could read
//             and no phone here had, so it cannot say which row it was
//   head      {period, phones: {<phone id>: <id of the last batch it stored>},
//              counts (counts.ts), seals, sum (checksum.ts),
//              mended? (mended.ts), unproven? (mend.ts)}
//
// Each but the head is sealed with three words more (crypto vault-record.ts):
// `era`, the label of its protection period, `seen`, the versions its writer had
// seen (sealing.ts), and a later app's `about`. The first two are no part of what
// is held as a payload, so no comparison of contents ever meets them. `about`
// stays in it: nobody here reads it, and whoever writes the record next carries
// it on (`aboutIn`).
//
// A record id is derived from the table and the row id under a key only the
// account's devices hold, so the server learns neither and two rows never share
// an id. A reader derives the id again from what it opened: an authentic
// payload in another record's place is refused. Keys a reader does not know
// stay in the payload and are written back.

import {
	isRecordModel,
	type RecordModel,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import type {
	VaultChangesDto,
	VaultWriteDto,
} from "@retrospend/api-contract/vault";
import {
	ALGORITHM_XCHACHA20_POLY1305,
	decodeSealed,
	derivedId,
	encodeSealed,
	FORMAT_VERSION,
	isAbout,
	isEra,
	isSeen,
	type Json,
	MOST_SEEN,
	openRecord,
	type Primitives,
	RECORD_SCHEMA_VERSION,
	readHeader,
	sealName,
	sealRecord,
	VAULT_ENTITIES,
} from "@retrospend/crypto";
import type { Keys, UnreadableWhy } from "./types";

export type Payload = { [key: string]: Json };
export type WireRecordDto = VaultChangesDto["records"][number];
type Bad =
	| { bad: "unreadable"; why: UnreadableWhy }
	/** `isForeign`: a phone of this account sealed it for this very place, in another protection period. */
	| { bad: "altered"; isForeign?: true };
export type Opened =
	/** `seen`: what its writer had seen of the record (sealing.ts); empty for a head. */
	{ payload: Payload; seen: string[] } | Bad;
const NEWER: Bad = { bad: "unreadable", why: "newer_app" };

export const isGivenUp = (payload: Payload | null | undefined) =>
	payload?.deleted === true && payload.givenUp === true;

export const headId = (p: Primitives, keys: Keys) =>
	derivedId(p, keys.idKey, ["head"]);

export const recordId = (
	p: Primitives,
	keys: Keys,
	table: string,
	rowId: string,
) => derivedId(p, keys.idKey, [table, rowId]);

/** The row's id as one text: its primary key, or the JSON list of a key with several columns. */
export function rowIdOf(table: RecordModel, row: WireRow): string {
	const [, ...key] = recordKey({ table, row });
	return key.length === 1 ? (key[0] as string) : JSON.stringify(key);
}

/** The table and row id a payload is about, or null for one that names none. */
export function placeOf(
	payload: Payload,
): { table: RecordModel; rowId: string } | null {
	const { table, row, id, deleted } = payload;
	if (typeof table !== "string" || !isRecordModel(table)) return null;
	if (deleted === true)
		return typeof id === "string" ? { table, rowId: id } : null;
	if (row === null || typeof row !== "object" || Array.isArray(row))
		return null;
	return { table, rowId: rowIdOf(table, row) };
}

const placeInVault = (
	keys: Keys,
	id: string,
	version: number,
	head: boolean,
) => ({
	userId: keys.userId,
	recordId: id,
	version,
	...(head ? VAULT_ENTITIES.head : VAULT_ENTITIES.row),
});

/** What is sealed beside the payload of a record that is not the head. */
export interface Words {
	/** The label of the protection period (period.ts, `labelOf`). */
	era: string;
	/** The versions its writer had seen; none for a new record. */
	seen: readonly string[];
}
/** As long as they ever get. A record is planned with these: what it says in the end is known only when it is sealed. */
export const WIDEST: Words = {
	era: "A".repeat(11),
	seen: Array.from({ length: MOST_SEEN }, () => `${2 ** 31 - 1}:AAAAAAAA`),
};

/** The whole of what is sealed for a record. */
export const withWords = (payload: Payload, { era, seen }: Words): Payload => ({
	...payload,
	era,
	...(seen.length > 0 && { seen: [...seen] }),
});

/** A later app's notes on a record, for whoever writes it next. */
export const aboutIn = (payload: Payload | null | undefined): Payload =>
	payload?.about === undefined ? {} : { about: payload.about };

/** What a record that opened says, or why it is none of this app's: the one place that knows both, for the reader and the writer. */
function readRecord(
	p: Primitives,
	keys: Keys,
	id: string,
	{ era, seen, ...payload }: Payload,
): { era: string; opened: Extract<Opened, { payload: Payload }> } | Bad {
	// It is a phone's own work, in a form this one does not know.
	const isKnown =
		isEra(era) &&
		(seen === undefined || isSeen(seen)) &&
		(payload.about === undefined || isAbout(payload.about));
	if (!isKnown) return NEWER;
	const said = { era, opened: { payload, seen: isSeen(seen) ? seen : [] } };
	if (isGivenUp(payload)) return said;
	const place = placeOf(payload);
	if (!place) return NEWER;
	const isIts = recordId(p, keys, place.table, place.rowId) === id;
	return isIts ? said : { bad: "altered" };
}

/** What a phone knows that opens the records of one pull. */
interface Reader {
	/** The label of the period it is in; none before it knows one. */
	era?: string;
	/** The name of the sealing its own copy of a record is from. */
	nameOfOwn?: (id: string) => string | undefined;
}

/**
 * Opens the records of one pull. It never throws: one that is not ours says why
 * instead. A record with the label of another period is an old copy put in the
 * place of a newer one. A phone that knows no period yet compares nothing, and the
 * checksum finds it (sync.ts, `takeIn`). The head has no label: whose it is,
 * `isOtherPeriod` says, before anything is taken in.
 */
export function opener(
	p: Primitives,
	keys: Keys,
	{ era, nameOfOwn }: Reader = {},
): (wire: WireRecordDto) => Opened {
	const idOfHead = headId(p, keys);
	return (wire) => {
		const isOwn = () => nameOfOwn?.(wire.id) === sealOf(wire);
		return opened(p, keys, wire, wire.id === idOfHead, era, isOwn);
	};
}
export const openWire = (
	p: Primitives,
	keys: Keys,
	wire: WireRecordDto,
	reader?: Reader,
) => opener(p, keys, reader)(wire);

/** The bytes with the two first ones as this app writes them. They are bound to the content, so what opens like that was sealed with them, and only they are damaged. */
function asOurs(sealed: Uint8Array): Uint8Array {
	const bytes = sealed.slice();
	bytes[0] = FORMAT_VERSION;
	bytes[1] = ALGORITHM_XCHACHA20_POLY1305;
	return bytes;
}

function opened(
	p: Primitives,
	keys: Keys,
	wire: WireRecordDto,
	head: boolean,
	wanted: string | undefined,
	isOwn: () => boolean,
): Opened {
	// A deletion is a sealed record too: nobody but a device can delete.
	if (wire.ciphertext === null) return { bad: "altered" };
	let isOther = false;
	try {
		const sealed = decodeSealed(wire.ciphertext);
		const header = readHeader(sealed);
		isOther =
			header.version !== FORMAT_VERSION ||
			header.algorithm !== ALGORITHM_XCHACHA20_POLY1305;
		if (!isOther && !keys.find(header.keyId))
			return { bad: "unreadable", why: "missing_key" };
		const { schemaVersion, record } = openRecord(
			p,
			keys.find,
			placeInVault(keys, wire.id, wire.version, head),
			isOther ? asOurs(sealed) : sealed,
		);
		if (schemaVersion > RECORD_SCHEMA_VERSION) return NEWER;
		// No account ever had one of before.
		if (schemaVersion !== RECORD_SCHEMA_VERSION) return { bad: "altered" };
		if (head) return { payload: record, seen: [] };
		const said = readRecord(p, keys, wire.id, record);
		if ("bad" in said) return said;
		return wanted !== undefined && said.era !== wanted
			? { bad: "altered", isForeign: true }
			: said.opened;
	} catch {
		// Another form of a newer app looks like a damaged one here, and must never
		// be given up. It is no newer app's when this phone has that very sealing.
		return isOther && !isOwn() ? NEWER : { bad: "altered" };
	}
}

/** The name of the sealing the server gave (crypto `sealName`), also of one that nobody can open; empty when there is none, which no commit takes. */
export function sealOf({
	ciphertext,
}: Pick<WireRecordDto, "ciphertext">): string {
	try {
		return ciphertext === null ? "" : sealName(decodeSealed(ciphertext));
	} catch {
		return "";
	}
}

function sealed(
	p: Primitives,
	keys: Keys,
	id: string,
	base: number,
	record: Payload,
	head: boolean,
): VaultWriteDto {
	const place = placeInVault(keys, id, base + 1, head);
	return {
		id,
		collectionId: place.collectionId,
		entity: place.entity,
		baseVersion: base,
		ciphertext: encodeSealed(
			sealRecord(p, keys.sealWith, place, RECORD_SCHEMA_VERSION, record),
		),
	};
}

/**
 * The write that makes `payload` version `base + 1` of the record. It throws on
 * anything a reader would refuse (`readRecord`): words of another form, a table
 * nobody knows, a row under another one's id. An app would write what no phone can
 * read again.
 */
export function sealWrite(
	p: Primitives,
	keys: Keys,
	id: string,
	base: number,
	payload: Payload,
	words: Words,
): VaultWriteDto {
	const record = withWords(payload, words);
	// A payload that carries them itself would hide what the words say.
	const isTwice = "era" in payload || "seen" in payload;
	if (isTwice || "bad" in readRecord(p, keys, id, record))
		throw new Error("A record can't say that of itself");
	return sealed(p, keys, id, base, record, false);
}

/** The same for the head, which goes last and says none of that. */
export const sealHead = (
	p: Primitives,
	keys: Keys,
	base: number,
	payload: Payload,
): VaultWriteDto => sealed(p, keys, headId(p, keys), base, payload, true);
