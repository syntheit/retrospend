// One pull: every page of the feed since the last one.
import { fromVault, VaultFailure } from "./network";
import type { WireRecordDto } from "./records";
import type { Host } from "./types";

export interface Pulled {
	/** What was not stored yet. */
	wires: WireRecordDto[];
	cursor: string;
	/** Every record id the vault has, when the pull went over all of it. */
	seen: ReadonlySet<string> | null;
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
	let seen = from === undefined ? new Set<string>() : null;
	let wires: WireRecordDto[] = [];
	for (;;) {
		try {
			const page = await fromVault(() => host.vault.changes({ cursor }));
			wires.push(...page.records);
			for (const { id } of page.records) seen?.add(id);
			cursor = page.cursor;
			if (!page.hasMore) return { wires, cursor, seen };
			if (onPage) {
				await onPage({ wires, cursor, seen: null });
				wires = [];
			}
		} catch (error) {
			// The server was restored, or the cursor is from another key set.
			if (!(error instanceof VaultFailure && error.startOver) || !cursor)
				throw error;
			cursor = undefined;
			seen = new Set();
			wires = [];
		}
	}
}
