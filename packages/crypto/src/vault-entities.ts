// The vault entity registry: the one owner of every entity number and the
// collection id its records live in. The server stores both as given and never
// interprets them (api-contract vault: "the clients' entity number"), and both
// go into a record's AAD (format.ts), so a client that disagrees with another
// about one cannot open the other's records. Add an entity here, never as a
// literal beside the code that seals it.
//
// A collection id is only a label. There is no key per collection: every
// record is sealed under the account's collection key (random, wrapped by the
// account key at enable, named by the keyId in the record header), so a new
// collection needs no key derivation and no new wrap.
//
// Numbers are never reused or renumbered. This file imports nothing, so the
// engine can read it without pulling in libsodium.

export const VAULT_ENTITIES = {
	/** An expense row (the sealed twin of the expense table). */
	expense: { entity: 1, collectionId: "expenses" },
	/**
	 * A frozen value (frozen-values.ts): what an own expense row was first
	 * valued at in the book currency, kept so a rate rewrite never moves it.
	 */
	frozenValue: { entity: 2, collectionId: "frozen-values" },
} as const;

export type VaultEntityName = keyof typeof VAULT_ENTITIES;
