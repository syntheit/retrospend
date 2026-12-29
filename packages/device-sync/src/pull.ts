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
	/** The server no longer knew the cursor: it was restored. */
	restored: boolean;
	/** With the first page of a look at the whole vault. */
	isFirst: boolean;
}

/**
 * `onPage` stores a page before the next one is asked for: only for the first
 * pull ever, which may be long and shows nothing until it is whole. Later pulls
 * are taken in at the end, so the rows never show half of another phone's
 * upload. False: it was not stored, and stays for the end.
 */
export async function pullPages(
	host: Pick<Host, "vault">,
	from: string | undefined,
	onPage?: (page: Pulled) => Promise<boolean>,
): Promise<Pulled> {
	let cursor = from;
	let ids = new Set<string>();
	let whole = from === undefined;
	let restored = false;
	let isFirst = whole;
	let wires: WireRecordDto[] = [];
	for (;;) {
		try {
			const page = await fromVault(() => host.vault.changes({ cursor }));
			wires.push(...page.records);
			for (const { id } of page.records) ids.add(id);
			cursor = page.cursor;
			const pulled = { wires, cursor, ids, whole, restored, isFirst };
			if (!page.hasMore) return pulled;
			if (await onPage?.(pulled)) {
				wires = [];
				isFirst = false;
			}
		} catch (error) {
			// The server was restored, or the cursor is from another key set.
			if (!(error instanceof VaultFailure && error.startOver) || !cursor)
				throw error;
			cursor = undefined;
			restored = true;
			ids = new Set();
			whole = true;
			isFirst = true;
			wires = [];
		}
	}
}
