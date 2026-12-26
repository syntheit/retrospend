import { useCallback, useEffect, useRef, useState } from "react";
import { useSession } from "@/auth/session";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { LedgerRow } from "./PersonSections";
import type { PersonRef } from "./source";

/**
 * The shared expenses beyond the newest few the person page carries: "Show
 * all" reads the ledger from its first page, then the rest page by page. What
 * was opened is read again after a change, also while the page is behind
 * another, since coming back reads only the page above it.
 */
export function useLedgerMore(person: PersonRef) {
	const { api } = useSession();
	const [rows, setRows] = useState<LedgerRow[] | null>(null);
	const [cursor, setCursor] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const opened = useRef(false);
	const shown = useRef({ rows, cursor });
	shown.current = { rows, cursor };
	// Moves with every change: an answer asked for before it is dropped.
	const changes = useRef(0);
	// The change being read again, 0 for none. Until it is, the cursor is the
	// old rows' and a tap would skip or lose rows, so it does nothing.
	const rereading = useRef(0);

	const read = useCallback(
		async (after: string | undefined) => {
			if (!api || busy || rereading.current) return;
			opened.current = true;
			const asked = changes.current;
			setBusy(true);
			try {
				const page = await api.people.ledger({
					type: person.type,
					id: person.id,
					cursor: after,
				});
				if (asked !== changes.current) return;
				setRows((prev) => [...(after ? (prev ?? []) : []), ...page.items]);
				setCursor(page.nextCursor);
			} catch {
				// The button stays; a second tap tries again.
			} finally {
				setBusy(false);
			}
		},
		[api, busy, person.type, person.id],
	);

	// From the first page again, to as many rows as show, or to the end if the
	// end showed. The old rows stay until all of those are there.
	const readAgain = useCallback(async () => {
		if (!api || !opened.current) return;
		const asked = ++changes.current;
		rereading.current = asked;
		const want = shown.current.rows?.length ?? 0;
		const whole = shown.current.rows !== null && shown.current.cursor === null;
		const items: LedgerRow[] = [];
		let next: string | null = null;
		try {
			do {
				const page: Awaited<ReturnType<typeof api.people.ledger>> =
					await api.people.ledger({
						type: person.type,
						id: person.id,
						cursor: next ?? undefined,
						// The most a page holds: fewer requests.
						limit: 200,
					});
				if (asked !== changes.current) return;
				items.push(...page.items);
				next = page.nextCursor;
			} while (next !== null && (whole || items.length < want));
			setRows(items);
			setCursor(next);
		} catch {
			// Offline: the rows stay as they were read.
		} finally {
			if (rereading.current === asked) rereading.current = 0;
		}
	}, [api, person.type, person.id]);
	useEffect(() => {
		const stop = subscribeEntryChanges(() => void readAgain());
		return () => {
			// A page that is gone asks for no more.
			changes.current += 1;
			stop();
		};
	}, [readAgain]);

	return {
		rows,
		hasMore: rows !== null && cursor !== null,
		loadAll: () => read(undefined),
		loadMore: () => read(cursor ?? undefined),
	};
}
