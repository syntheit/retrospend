"use client";

import { FIGURE_NOT_PLANNED_YET } from "@retrospend/domain/envelope/verdict";
import { usePoolWords } from "~/components/money/use-pool-words";
import { api } from "~/trpc/react";
import type { MonthData } from "./use-month";

/** The name of the To assign pool in the book's style. */
export const usePoolName = (month: MonthData | null): string =>
	usePoolWords()(month?.toAssign.poolName);

type Figures = readonly { id: string }[];

/** The pool's name for a preview shown where no budget is at hand. The budget is read only when the preview says something of the pool. */
export function usePoolNameIn(
	preview:
		| {
				readonly changes: Figures;
				readonly unchanged: Figures;
				readonly unavailable: Figures;
		  }
		| null
		| undefined,
): string {
	const isSaid = [
		...(preview?.changes ?? []),
		...(preview?.unchanged ?? []),
		...(preview?.unavailable ?? []),
	].some(({ id }) => id === FIGURE_NOT_PLANNED_YET);
	const month = api.envelope.getMonth.useQuery(
		{},
		{ enabled: isSaid, retry: false },
	);
	return usePoolName(month.data ?? null);
}
