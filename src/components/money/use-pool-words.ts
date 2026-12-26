"use client";

import { useTranslations } from "next-intl";

export type PoolName = "NOT_PLANNED_YET" | "TO_ASSIGN";

/**
 * Words for the budget's pool: "Not planned yet" in every style except Every
 * dollar, which has To assign (owner 2026-10-22f). The server says which
 * (`poolName` of its budget answers).
 */
export function usePoolWords(): (name: PoolName | null | undefined) => string {
	const t = useTranslations("budgetSheets.pool");
	return (name) => t(name === "TO_ASSIGN" ? "toAssign" : "notPlannedYet");
}
