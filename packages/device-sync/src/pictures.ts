import type { WireRow } from "@retrospend/api-contract/protection-rows";

/**
 * The rows without a picture that no account shows, which the server refuses.
 * The phone keeps the picture of an account that was deleted, for its undo, and
 * an older copy of an account may show none. So a turn-off hands none back, and
 * nobody is told that the server lacks one.
 */
export function withoutUnshownPictures<
	T extends { table: string; row: WireRow },
>(rows: readonly T[]): T[] {
	const showing = new Set(
		rows.flatMap(({ table, row }) =>
			table === "AssetAccount" && row.iconKind === "IMAGE" ? [row.id] : [],
		),
	);
	return rows.filter(
		({ table, row }) =>
			table !== "AccountPicture" || showing.has(row.accountId ?? null),
	);
}
