import type { RetrospendClient } from "@retrospend/api-client";
import { useCallback, useEffect, useState } from "react";
import { useSession } from "@/auth/session";
import { fetchEntryCategories } from "@/features/entry/catalog";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { Run } from "./run";

type Expense = Awaited<ReturnType<RetrospendClient["expenses"]["get"]>> & {
	/** The expense to open: the parent, for a part of a spread one. */
	open: string;
};
export interface StoppingRows {
	loading: boolean;
	/** The ones still filed under a category that is not the person's. */
	expenses: Expense[];
	/** Some could not be asked for: the phone has no connection. */
	offline: boolean;
	/** Something that is no expense, which no sheet can change. */
	other: boolean;
	/** An earlier run named some too, and these came after them. */
	more: boolean;
	/** What the person can do about it: read them again, or try the run again once none is left. */
	next: "reload" | "retry" | "close";
	reload(): void;
}
type Read = Pick<StoppingRows, "expenses" | "offline">;

const isOffline = (error: unknown) =>
	(error as { status?: number } | null)?.status === undefined;

/** Asks the server for each. One that is gone or cannot be read is left out: the next run names what still stops it. */
async function read(api: RetrospendClient, ids: string[]): Promise<Read> {
	const [categories, ...found] = await Promise.allSettled([
		fetchEntryCategories(api),
		// A part of a spread expense comes as "part parent" (own-rows.ts): it is
		// the part that stops the run, and the parent that can be edited.
		...ids.map(async (named) => {
			const [id = named, parent] = named.split(" ");
			return { ...(await api.expenses.get({ id })), open: parent ?? id };
		}),
	]);
	const offline = [categories, ...found].some(
		(r) => r.status === "rejected" && isOffline(r.reason),
	);
	const own =
		categories.status === "fulfilled"
			? new Set(categories.value.map((c) => c.id))
			: null;
	const expenses = found.flatMap((r) =>
		r.status === "fulfilled" &&
		r.value.categoryId !== null &&
		!own?.has(r.value.categoryId)
			? [r.value]
			: [],
	);
	return { expenses, offline };
}

/**
 * The person's own rows that stopped turning protection on: they name a row
 * that is someone else's (the server's own-rows.ts). Read again after every
 * change of an entry, an Undo included. Null for any other end of a run.
 */
export function useStoppingRows(run: Run | null): StoppingRows | null {
	const { api } = useSession();
	const end =
		run?.phase === "done" && !run.ok && run.direction === "on" ? run : null;
	const rows = end?.rows;
	const [found, setFound] = useState<{ of: typeof rows; read: Read } | null>(
		null,
	);
	const [attempt, setAttempt] = useState(0);
	const reload = useCallback(() => setAttempt((n) => n + 1), []);
	useEffect(
		() => (rows ? subscribeEntryChanges(reload) : undefined),
		[rows, reload],
	);
	useEffect(() => {
		// Read again: a change was made, or the person asked.
		void attempt;
		if (!rows || !api) return;
		const ids = rows.filter((r) => r.table === "Expense").map((r) => r.id);
		if (ids.length === 0)
			return setFound({ of: rows, read: { expenses: [], offline: false } });
		let live = true;
		void read(api, ids).then((next) => {
			if (live) setFound({ of: rows, read: next });
		});
		return () => {
			live = false;
		};
	}, [api, rows, attempt]);
	if (!rows) return null;
	const now = found?.of === rows ? found.read : null;
	const other = rows.some((r) => r.table !== "Expense");
	const isClear = now !== null && now.expenses.length === 0 && !other;
	return {
		loading: now === null,
		expenses: now?.expenses ?? [],
		offline: now?.offline ?? false,
		other,
		more: end?.more === true,
		next: now?.offline ? "reload" : isClear ? "retry" : "close",
		reload,
	};
}
