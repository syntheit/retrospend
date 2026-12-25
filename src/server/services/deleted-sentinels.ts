import {
	DELETED_GUEST_NAME,
	DELETED_SHADOW_NAME,
	DELETED_USER_NAME,
} from "@retrospend/domain/person-name";

export { DELETED_GUEST_NAME, DELETED_SHADOW_NAME, DELETED_USER_NAME };

/**
 * The stand-ins a deleted person leaves on the shared records. A deleted
 * user and a deleted guest become one shared sentinel. A deleted ghost
 * (shadow profile) becomes its own, because two ghosts must never collapse
 * into one party: one ghost's debt and another's credit would cancel in the
 * balances of the people who remain.
 */
export const DELETED_USER_SENTINEL = "DELETED_USER";

export const DELETED_GUEST_SENTINEL = "DELETED_GUEST";

/**
 * What to call the guest of an id, given their session as looked up. The one
 * owner of that answer: no session is a deleted guest, whether the id is the
 * sentinel or the guest's old one, which the audit log's `changes` keep. A
 * session goes when the guest deletes their data, an admin removes them, or the
 * sidecar cleans up after them. It also goes when a guest signs up: every record
 * then names the user, but the old id in `changes` stays and reads as deleted.
 * Pass null only for "looked and not there", never for a lookup that failed.
 *
 * Three readers leave a gone person's name empty on purpose, because the client
 * or the reader's language says "Someone": notices (notifications.ts), the faces
 * of Needs you, and the budget's Owed list.
 */
export const guestNameOf = (
	session: { readonly name: string } | null | undefined,
): string => session?.name ?? DELETED_GUEST_NAME;

export const DELETED_SHADOW_SENTINEL = "DELETED_SHADOW";

/** The sentinel of one deleted ghost: the prefix, an underscore, the ghost's id. */
export const deletedShadowSentinel = (shadowId: string) =>
	`${DELETED_SHADOW_SENTINEL}_${shadowId}`;

/** Whether an id is a deleted ghost's sentinel (the old shared one included). */
export const isDeletedShadow = (id: string) =>
	id.startsWith(DELETED_SHADOW_SENTINEL);
