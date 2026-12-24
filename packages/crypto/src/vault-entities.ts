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
	/**
	 * A month close (engine month-close-records.ts): the numbers a month ended
	 * with, sealed so the device that closes it never sends an amount. Its id
	 * is derived (month-close.ts), and the vault's insert-if-absent is the
	 * compare-and-swap between two devices that close the same month.
	 */
	monthClose: { entity: 3, collectionId: "month-closes" },
	/** The acknowledgement of a close ("Done"): its own record, so a tap never races a revision. */
	monthCloseAck: { entity: 4, collectionId: "month-close-acks" },
	/**
	 * A budget movement row. Schema version 1 is the PLAN_FUND row a close-time
	 * funding batch writes under derived ids (month-close.ts); the other kinds
	 * are the K9 client's and take client ids, with their payload in a later
	 * schema version.
	 */
	budgetMovement: { entity: 5, collectionId: "budget-movements" },
	/**
	 * One full database row of any table, or its deletion (device-sync
	 * records.ts). Its id is derived from the table and the row's key.
	 */
	row: { entity: 6, collectionId: "rows" },
	/**
	 * The one record every upload batch bumps, so two phones never upload over
	 * the same state (device-sync records.ts).
	 */
	head: { entity: 7, collectionId: "head" },
} as const;

export type VaultEntityName = keyof typeof VAULT_ENTITIES;
