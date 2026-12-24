import type { RecordKey } from "@retrospend/crypto";

/**
 * The keys in use. Ask for each key when it is needed: once the holder is
 * wiped every one of these throws, so nothing is ever sealed with a zeroed key.
 */
export interface CurrentKeys {
	accountKey(): Uint8Array;
	/** The key new records are sealed with; throws while the key set is changed. Every device holds every key, so any one opens everywhere. */
	sealKey(): RecordKey;
	/** The key of a record's key id, in the shape `openRecord` asks for. */
	findKey(keyId: Uint8Array): Uint8Array | undefined;
}
