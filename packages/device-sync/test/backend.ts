import type { VaultChangesDto } from "@retrospend/api-contract/vault";
import type { UploadHost } from "../src";

export type Vault = UploadHost["vault"];

export interface Damage {
	key?: true;
	nonce?: true;
	raised?: true;
	silent?: true;
}

export interface Backend {
	userId: string;
	vault: Vault;
	/** Records in a page of the feed; small, so a pull has several. */
	pageSize: number;
	/** Puts these records back as a restored server has them. */
	restore(records: VaultChangesDto["records"]): Promise<void>;
	/**
	 * Damages a stored record, as a broken disk would: a byte of its content, or
	 * of the id of its key, or of its nonce, which names the sealing (`nonce`).
	 * `raised`: its version is one higher after it.
	 * `silent`: the feed does not give it again (in memory only).
	 */
	damage(id: string, how?: Damage): Promise<void>;
	/**
	 * Opens a transaction that holds the feed back: until the answer is called,
	 * nothing written from now on is given to anybody.
	 */
	hold(): Promise<() => Promise<void>>;
	/** Long enough for a rate limit or an open transaction to end. */
	settle(): Promise<void>;
}
