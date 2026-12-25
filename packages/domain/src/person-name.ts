/**
 * What the server writes in place of a person who deleted their account or
 * whose records were removed. Stored data as the reader sees it, so the words
 * stay as they are in every language. The one owner of these names.
 */
export const DELETED_USER_NAME = "Deleted User";
export const DELETED_GUEST_NAME = "Deleted Guest";
export const DELETED_SHADOW_NAME = "Deleted Participant";

const WHOLE: ReadonlySet<string> = new Set([
	DELETED_USER_NAME,
	DELETED_GUEST_NAME,
	DELETED_SHADOW_NAME,
]);

/**
 * A name short enough for a row or a sentence: the first word ("Lucía paid").
 * The stand-in for a deleted person stays whole, because its first word is no
 * name ("Deleted paid"). Empty for an empty name.
 */
export function shortPersonName(name: string): string {
	const trimmed = name.trim();
	return WHOLE.has(trimmed) ? trimmed : (trimmed.split(/\s+/)[0] ?? "");
}
