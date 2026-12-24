// One pull: every page of the feed since the last one.
import { fromVault, VaultFailure } from "./network";
import type { WireRecordDto } from "./records";
import type { Host } from "./types";

export interface Pulled {
	/** What was not stored yet. */
	wires: WireRecordDto[];
	cursor: string;
	/** Every record id the pull gave, stored or not. */
	ids: ReadonlySet<string>;
	/** The pull went over the whole vault. */
	whole: boolean;
}

/**
 * `onPage` stores a page before the next one is asked for: only for the first
 * pull ever, which may be long and shows nothing until it is whole. Later pulls
 * are taken in at the end, so the rows never show half of another phone's
 * upload.
 */
export async function pullPages(
	host: Pick<Host, "vault">,
	from: string | undefined,
	onPage?: (page: Pulled) => Promise<void>,
): Promise<Pulled> {
	let cursor = from;
	let ids = new Set<string>();
	let whole = from === undefined;
	let wires: WireRecordDto[] = [];
	for (;;) {
		try {
			const page = await fromVault(() => host.vault.changes({ cursor }));
			wires.push(...page.records);
			for (const { id } of page.records) ids.add(id);
			cursor = page.cursor;
			if (!page.hasMore) return { wires, cursor, ids, whole };
			if (onPage) {
				await onPage({ wires, cursor, ids, whole: false });
				wires = [];
			}
		} catch (error) {
			// The server was restored, or the cursor is from another key set.
			if (!(error instanceof VaultFailure && error.startOver) || !cursor)
				throw error;
			cursor = undefined;
			ids = new Set();
			whole = true;
			wires = [];
		}
	}
}
