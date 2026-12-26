import type { RetrospendClient } from "@retrospend/api-client";
import { readUntilKnown } from "@retrospend/domain/save-outcome";
import { useNetworkState } from "expo-network";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSession } from "@/auth/session";
import { onReadsInvalidated } from "@/features/read/readLedger";
import { useDeviceView } from "@/features/settings/categories/deviceView";
import { useCategoryDevice } from "@/features/settings/categories/useCategoryDevice";
import { wait } from "@/features/write/useUnsure";
import { isGone } from "@/lib/failure";
import {
	type CatalogState,
	entryCategoriesWithDevice,
	fetchEntryCategories,
	loadEntryCatalog,
} from "./catalog";
import { type PendingWrite, sentBody } from "./draft";
import { subscribeEntryChanges } from "./events";
import { fetchPreview, type PreviewState } from "./preview";
import type { EntryForm } from "./useEntryForm";

/**
 * Categories, people and currencies: cached first, then fresh. With both
 * switches on (the dev flag and the server's categoryWrites) the categories are
 * the phone's view of them, the same one the Categories list shows: a category
 * made offline is listed, and a count switch made offline sets the default of
 * a new expense. The device's fields are laid over the loaded catalog here,
 * never kept in the read cache.
 */
export function useEntryCatalog(): CatalogState {
	const { api, local, state } = useSession();
	const me = state.status === "signedIn" ? state.me : null;
	const [catalog, setCatalog] = useState<CatalogState>({ status: "loading" });
	const home = me?.homeCurrency;
	const fallback = me?.defaultCurrency;
	const device = useCategoryDevice(true);
	const hasDevice = device !== null;

	useEffect(() => {
		if (!api || !local || !home || !fallback) {
			setCatalog({ status: "error" });
			return;
		}
		let cancelled = false;
		loadEntryCatalog(
			api,
			local.cache,
			{ homeCurrency: home, defaultCurrency: fallback },
			(cached) => {
				if (!cancelled) setCatalog(cached);
			},
		).then((next) => {
			if (!cancelled) setCatalog(next);
		});
		return () => {
			cancelled = true;
		};
	}, [api, local, home, fallback]);

	// A category the phone made or switched is acked and then pulled: the listed
	// rows are asked for again on every change of the outbox, so the version a
	// later write rests on and a category the server now has arrive with it.
	useEffect(() => {
		if (!api || !hasDevice) return;
		let live = true;
		const unsubscribe = subscribeEntryChanges(() => {
			fetchEntryCategories(api).then(
				(categories) => {
					if (!live) return;
					setCatalog((now) =>
						now.status === "ready"
							? {
									...now,
									catalog: {
										...now.catalog,
										categories,
									},
								}
							: now,
					);
				},
				() => undefined,
			);
		});
		return () => {
			live = false;
			unsubscribe();
		};
	}, [api, hasDevice]);

	const view = useDeviceView(
		catalog.status === "ready" ? catalog.catalog.categories : null,
		device,
	);
	return useMemo(
		() =>
			catalog.status === "ready" && view
				? {
						...catalog,
						catalog: {
							...catalog.catalog,
							categories: entryCategoriesWithDevice(
								catalog.catalog.categories,
								view,
							),
						},
					}
				: catalog,
		[catalog, view],
	);
}

const PREVIEW_DELAY_MS = 350;

/** What reading the open expense again came to: `moved` when it was a newer one, now under the edit. */
export type Reread = "moved" | "same" | "offline";

/**
 * The server's dry run of `write`, asked 350 ms after the last change so
 * typing an amount does not send a request per key. The answer is kept with
 * the body it was for: a preview of an older body never shows as current, so
 * Save can wait for the preview of what it is about to send. A dry run that
 * could not reach the server is asked again when the network returns, and
 * `retry` asks again on request (after a refusal too). An answer is also asked
 * again once a write or a pull may have moved what it was about. `reread`: for
 * a dry run that was refused because the expense changed since it was read.
 * `paused`: an edit is on its way, or nobody can tell whether it was saved: the
 * saved expense may be that very edit, so nothing is asked until it is known.
 */
export function useEntryPreview(
	write: PendingWrite | null,
	reread: () => Promise<Reread> = async () => "same",
	paused = false,
): {
	state: PreviewState;
	retry: () => void;
} {
	const { api } = useSession();
	const online = useNetworkState().isInternetReachable !== false;
	const [attempt, setAttempt] = useState(0);
	const [kept, setKept] = useState<{
		signature: string;
		attempt: number;
		state: PreviewState;
	}>({ signature: "", attempt: 0, state: { status: "idle" } });
	// A new object every render, but the same text while nothing changed.
	const signature = write
		? `${write.entity}:${write.kind ?? "create"}:${JSON.stringify(sentBody(write))}`
		: "";
	const state: PreviewState = !write
		? { status: "idle" }
		: kept.signature === signature && kept.attempt === attempt
			? kept.state
			: { status: "loading" };
	const retry = useCallback(() => setAttempt((n) => n + 1), []);

	// Back online: an offline answer is asked again.
	const wasOffline = useRef(false);
	wasOffline.current = state.status === "offline";
	useEffect(() => {
		if (online && wasOffline.current) retry();
	}, [online, retry]);

	// Only an answer that stands: one still on its way comes after whatever
	// changed, and its own request counts as a write too.
	const stands = useRef(false);
	stands.current = state.status === "ready";
	useEffect(
		() =>
			onReadsInvalidated(() => {
				if (stands.current) retry();
			}),
		[retry],
	);

	// What was answered before a save does not stand after it.
	useEffect(() => {
		if (paused) return retry;
	}, [paused, retry]);

	const latest = useRef(reread);
	latest.current = reread;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `write` is read through `signature`; `attempt` asks again
	useEffect(() => {
		if (!api || !write || paused) return;
		let cancelled = false;
		const timer = setTimeout(() => {
			void (async () => {
				let next = await fetchPreview(api, write);
				if (cancelled) return;
				if (next.status === "refused" && next.reason === "changed") {
					const end = await latest.current();
					// The body is another one now, and asks for itself.
					if (end === "moved") return;
					if (end === "offline") next = { status: "offline" };
				}
				if (!cancelled) setKept({ signature, attempt, state: next });
			})();
		}, PREVIEW_DELAY_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [api, signature, attempt, paused]);

	return { state, retry };
}

type ExpenseEntry = Awaited<ReturnType<RetrospendClient["expenses"]["get"]>>;
type SharedEntry = Awaited<
	ReturnType<RetrospendClient["shared-expenses"]["get"]>
>;

/** The saved expense an edit opens: yours alone, or one split with people. */
export type SavedEntry =
	| { kind: "expense"; entry: ExpenseEntry }
	| { kind: "shared"; entry: SharedEntry };

export type EditState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "error" }
	| { status: "ready"; saved: SavedEntry };

export const readSaved = (
	api: RetrospendClient,
	id: string,
	shared: boolean,
): Promise<SavedEntry> =>
	shared
		? api["shared-expenses"]
				.get({ id })
				.then((entry) => ({ kind: "shared", entry }))
		: api.expenses.get({ id }).then((entry) => ({ kind: "expense", entry }));

/** The open expense read again: `read` asks for it (null once it was deleted), `take` puts a newer one under the edit. */
export function useReread(form: Pick<EntryForm, "expense" | "rebaseOn">) {
	const { api } = useSession();
	const latest = useRef(form);
	latest.current = form;
	const read = useCallback(async (): Promise<SavedEntry | null> => {
		const { id, editing } = latest.current.expense;
		if (!api || !editing) return null;
		return readSaved(api, id, editing.source === "shared").catch((error) => {
			if (isGone(error)) return null;
			throw error;
		});
	}, [api]);
	/** `isUnsure`: it was read after a save nobody can tell of, and may be that very save. */
	const take = useCallback((row: SavedEntry | null, isUnsure = false) => {
		const { editing } = latest.current.expense;
		if (!row || row.entry.updatedAt === editing?.updatedAt) return "same";
		return latest.current.rebaseOn(row, isUnsure);
	}, []);
	/** For a save or a dry run that was refused because the expense changed. */
	const reread = useCallback(async (): Promise<Reread> => {
		const before = latest.current.expense.editing?.updatedAt;
		const end = await readUntilKnown({
			read,
			settle: (row) => take(row) !== "same",
			isOpen: () => true,
			wait,
			once: true,
		});
		if (end === "waiting") return "offline";
		// Someone else's answer to the same question may have come first.
		return latest.current.expense.editing?.updatedAt === before
			? "same"
			: "moved";
	}, [read, take]);
	return { read, take, reread };
}

/**
 * The saved expense an edit starts from, read fresh: an edit replaces the
 * server's row, so it must begin from the server's current values.
 */
export function useEditEntry(
	id: string | undefined,
	shared = false,
): EditState {
	const { api } = useSession();
	const [state, setState] = useState<EditState>(
		id ? { status: "loading" } : { status: "idle" },
	);
	useEffect(() => {
		if (!id) return;
		if (!api) {
			setState({ status: "error" });
			return;
		}
		let cancelled = false;
		setState({ status: "loading" });
		readSaved(api, id, shared).then(
			(saved) => !cancelled && setState({ status: "ready", saved }),
			() => !cancelled && setState({ status: "error" }),
		);
		return () => {
			cancelled = true;
		};
	}, [api, id, shared]);
	return state;
}

export type RateOptions = Awaited<
	ReturnType<RetrospendClient["entry"]["rateOptions"]>
>;

/** What the rate options are read for: the pair, the day and what was typed. */
export interface RateQuery {
	currency: string;
	date: string;
	/** The amount as decimal text, so each type comes back booked; null before one is typed. */
	amount: string | null;
	/** A typed rate as decimal text, booked the way Save books it. */
	customRate: string | null;
}

/**
 * Every rate type the pair offers, with its rate and the amount booked at
 * it, from GET /entry/rate-options (the server's numbers, shown as sent).
 * Null in the home currency, offline, or before the first answer. While a
 * newer question is out the last answer for the same currency stays, so the
 * line does not flicker as an amount is typed.
 */
export function useRateOptions(
	query: RateQuery,
	foreign: boolean,
): RateOptions | null {
	const { api } = useSession();
	const [kept, setKept] = useState<{
		currency: string;
		options: RateOptions;
	} | null>(null);
	const { currency, date, amount, customRate } = query;
	useEffect(() => {
		if (!api || !foreign) return;
		let cancelled = false;
		const timer = setTimeout(() => {
			api.entry
				.rateOptions({
					currency,
					date,
					...(amount ? { amount } : {}),
					...(customRate ? { customRate } : {}),
				})
				.then(
					(options) => {
						if (!cancelled) setKept({ currency, options });
					},
					// Offline or refused: the preview below says why; the line waits.
					() => {},
				);
		}, PREVIEW_DELAY_MS);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [api, foreign, currency, date, amount, customRate]);
	// An answer for another currency is never shown for this one.
	return foreign && kept?.currency === currency ? kept.options : null;
}
