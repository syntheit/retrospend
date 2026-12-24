import type { VaultChangesDto } from "@retrospend/api-contract/vault";
import type { Host } from "../src/types";

export type Vault = Host["vault"];

export interface Backend {
	userId: string;
	vault: Vault;
	/** Records in a page of the feed; small, so a pull has several. */
	pageSize: number;
	/** Puts these records back as a restored server has them. */
	restore(records: VaultChangesDto["records"]): Promise<void>;
	/** Long enough for a rate limit or an open transaction to end. */
	settle(): Promise<void>;
}
