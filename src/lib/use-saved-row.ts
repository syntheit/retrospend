"use client";

import {
	type Merge,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import {
	changedFields,
	isUnheard,
	readUntilKnown,
	settleSave,
	type Unsure,
} from "@retrospend/domain/save-outcome";
import { useEffect, useRef, useState } from "react";
import { isIdTaken, isStale } from "~/lib/stale";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The saved row an open form is made on. When it moved, the newer one goes
 * under the form: only what the person changed stays, and `moved` names what
 * Save would then replace. After a save nobody can tell of, the row is read
 * before anything else is sent (@retrospend/domain/save-outcome).
 */
export function useSavedRow<R, D extends object, F extends string>(o: {
	/** The row the form opened with; null for a new one. */
	opened: R | null;
	draftOf: (row: R | null) => D;
	draft: D;
	setDraft: (draft: D) => void;
	merge: Merge<D, F>;
	/** What moves with every save. */
	stampOf: (row: R) => unknown;
	/** The row as it is now, by its id also for a new one; null when there is none. Throws while it cannot be read. */
	read: () => Promise<R | null>;
	/** A save nobody could tell of went through. */
	onSaved: () => void;
	/** It is not there: say that it failed. */
	onFailed: () => void;
}) {
	const [base, setBase] = useState(() => ({
		row: o.opened,
		draft: o.draftOf(o.opened),
		/** What was changed on this row at a press of Save. */
		changed: [] as readonly F[],
	}));
	const [both, setBoth] = useState<readonly F[] | null>(null);
	const [dropped, setDropped] = useState<readonly F[]>([]);
	const [unsure, setUnsure] = useState<Unsure>(null);
	/** Reads of the row that ended with the form still open. */
	const [reads, setReads] = useState(0);
	const isOpen = useRef(true);
	const latest = useRef({ ...o, base });
	latest.current = { ...o, base };

	/** Puts the row under the form, or ends the form on it. False while it is still the old one. */
	const settle = (row: R | null, isUnsure: boolean): boolean => {
		if (row === null) return false;
		const {
			base,
			draft: mine,
			draftOf,
			stampOf,
			merge,
			...on
		} = latest.current;
		const now = draftOf(row);
		const forms = { opened: base.draft, mine, now };
		const end = isUnsure
			? settleSave(merge, forms, {
					changed: base.changed,
					isSameRow: base.row !== null && stampOf(row) === stampOf(base.row),
				})
			: { kind: "moved" as const, ...rebaseEdit(merge, forms) };
		if (end.kind === "old") return false;
		if (end.kind === "saved") {
			on.onSaved();
			return true;
		}
		setBase({ row, draft: now, changed: [] });
		on.setDraft(end.draft);
		setDropped(end.dropped);
		// Before anything was changed here, the newer one is simply the row.
		if (isUnsure || end.kept.length + end.dropped.length > 0)
			setBoth((m) => [...new Set([...(m ?? []), ...end.both])]);
		return true;
	};
	/** False when the row was not taken in, and nothing says so. */
	const reread = async (isUnsure: boolean): Promise<boolean> => {
		if (isUnsure) setUnsure("checking");
		const end = await readUntilKnown({
			read: () => latest.current.read(),
			settle: (row) => settle(row, isUnsure),
			isOpen: () => isOpen.current,
			wait,
			once: !isUnsure,
		});
		if (end === null) return true;
		if (isUnsure) setUnsure(end === "waiting" ? end : null);
		if (end !== "waiting") setReads((n) => n + 1);
		if (isUnsure && end === "old") latest.current.onFailed();
		return isUnsure || end === "known";
	};
	const run = useRef(reread);
	run.current = reread;

	useEffect(() => {
		isOpen.current = true;
		return () => {
			isOpen.current = false;
		};
	}, []);
	useEffect(() => {
		if (unsure !== "waiting") return;
		const retry = () => void run.current(true);
		window.addEventListener("online", retry);
		return () => window.removeEventListener("online", retry);
	}, [unsure]);

	return {
		/** The row the form is made on, and as the form it started. */
		base: base.row,
		saved: base.draft,
		/** Null until it moved; a field put back to the saved value is not among them. */
		moved:
			both?.filter((f) =>
				savesDifferently(o.merge.fields[f], o.draft, base.draft),
			) ?? null,
		/** Changed here, and not kept as the row was last read: it does not fit it. */
		dropped,
		unsure,
		reads,
		/** At a press of Save: false until it is known how the last one ended, which is then looked for again. */
		begin: (): boolean => {
			if (unsure === "waiting") void run.current(true);
			if (unsure) return false;
			const forms = { opened: base.draft, mine: o.draft };
			const changed = changedFields(o.merge, forms, base.changed);
			setBase((b) => ({ ...b, changed }));
			return true;
		},
		/** What a failed save or dry run asks for; false when there is only the failure to say. */
		failed: async (error: unknown): Promise<boolean> => {
			const isLate = base.row === null && isIdTaken(error);
			if (!isUnheard(error) && !isStale(error) && !isLate) return false;
			if (isStale(error)) return run.current(false);
			// Not waited for: a sheet cannot be closed while its save is pending.
			void run.current(true);
			return true;
		},
	};
}
