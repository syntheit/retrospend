"use client";

import {
	changedFields,
	type Merge,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import {
	isUnheard,
	readInTime,
	readUntilKnown,
	savedState,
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
	/** Gives up a read that hangs: the query library hands out the open one again otherwise. */
	cancel: () => void;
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
	/** The names from before the last press of Save, until it is known not to be refused. */
	const pressed = useRef<readonly F[] | null>(null);
	const isOpen = useRef(true);
	const latest = useRef({ ...o, base });
	latest.current = { ...o, base };

	/** Puts the row under the form. */
	const take = (row: R) => {
		const { base, draft: mine, draftOf, merge, setDraft } = latest.current;
		const now = draftOf(row);
		const forms = { opened: base.draft, mine, now };
		const end = rebaseEdit(merge, forms, base.changed);
		setBase({ row, draft: now, changed: [] });
		setDraft(end.draft);
		setDropped(end.dropped);
		// Before anything was changed here, the newer one is simply the row.
		if (end.kept.length + end.dropped.length > 0)
			setBoth((m) => [...new Set([...(m ?? []), ...end.both])]);
	};
	/** After a save nobody can tell of. False while the row is still the old one. */
	const settle = (row: R | null): boolean => {
		if (row === null) return false;
		const { base, draft: mine, draftOf, stampOf, merge } = latest.current;
		const state = savedState(
			merge,
			{ opened: base.draft, mine, now: draftOf(row) },
			base.changed,
			base.row !== null && stampOf(row) === stampOf(base.row),
		);
		if (state === "saved") latest.current.onSaved();
		if (state === "moved") take(row);
		return state !== "old";
	};
	const source = {
		read: () => latest.current.read(),
		cancel: () => latest.current.cancel(),
		wait,
	};
	const check = async () => {
		setUnsure("checking");
		const isHere = () => isOpen.current;
		const end = await readUntilKnown({ ...source, settle, isOpen: isHere });
		if (end === null) return;
		setUnsure(end === "waiting" ? end : null);
		if (end !== "waiting") setReads((n) => n + 1);
		if (end === "old") latest.current.onFailed();
	};
	/** For a save or a dry run that was refused because the row changed. False when it was not taken in. */
	const reread = async (): Promise<boolean> => {
		const answer = await readInTime(source);
		if (!isOpen.current) return true;
		if (!answer?.row) return false;
		take(answer.row);
		setReads((n) => n + 1);
		return true;
	};
	const run = useRef(check);
	run.current = check;

	useEffect(() => {
		isOpen.current = true;
		return () => {
			isOpen.current = false;
		};
	}, []);
	useEffect(() => {
		if (unsure !== "waiting") return;
		const retry = () => void run.current();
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
			if (unsure === "waiting") void run.current();
			if (unsure) return false;
			const forms = { opened: base.draft, mine: o.draft };
			const changed = changedFields(o.merge, forms, base.changed);
			pressed.current = base.changed;
			setBase((b) => ({ ...b, changed }));
			return true;
		},
		/** What a failed save or dry run asks for; false when there is only the failure to say. */
		failed: async (error: unknown): Promise<boolean> => {
			const isLate = base.row === null && isIdTaken(error);
			const before = pressed.current;
			pressed.current = null;
			// Refused: nothing of that press was stored.
			if (before && !isUnheard(error) && !isLate)
				setBase((b) => ({ ...b, changed: before }));
			if (!isUnheard(error) && !isStale(error) && !isLate) return false;
			if (isStale(error)) return reread();
			// Not waited for: a sheet cannot be closed while its save is pending.
			void run.current();
			return true;
		},
	};
}
