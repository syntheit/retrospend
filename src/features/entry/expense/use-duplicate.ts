"use client";

import { fromMinor } from "@retrospend/domain/money-minor";
import { api } from "~/trpc/react";
import { useSettled } from "../shared-ui";
import type { ExpenseDraft } from "./draft";

/** "A similar expense is already on this day" (create only, after a pause). */
export function useDuplicate(d: ExpenseDraft) {
	const q = useSettled(
		d.editing === null && d.title.trim() && d.minor
			? {
					title: d.title.trim(),
					amount: Number(fromMinor({ minor: d.minor, currency: d.currency })),
					currency: d.currency,
					date: new Date(`${d.date}T12:00:00`),
				}
			: null,
		800,
	);
	const { data } = api.expense.checkDuplicate.useQuery(
		q ?? { title: "x", amount: 1, currency: "USD", date: new Date() },
		{ enabled: !!q },
	);
	return d.editing === null && !!q && !!data?.isDuplicate;
}
