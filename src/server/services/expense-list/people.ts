/**
 * Names and faces for person keys (`<type>:<id>`), in one batch per kind:
 * users, people you added (shadow profiles) and guests.
 */
import {
	firstName,
	personKeyOf,
	type Who,
} from "@retrospend/domain/activity-rows";
import {
	DELETED_SHADOW_NAME,
	DELETED_USER_NAME,
	DELETED_USER_SENTINEL,
	guestNameOf,
	isDeletedShadow,
} from "~/server/services/deleted-sentinels";
import type { Prisma } from "~prisma";

type Db = Prisma.TransactionClient;

export { firstName, personKeyOf, type Who };

export async function resolvePeople(
	db: Db,
	keys: Iterable<string>,
): Promise<Map<string, Who>> {
	const byType: Record<string, string[]> = { user: [], shadow: [], guest: [] };
	for (const key of new Set(keys)) {
		const at = key.indexOf(":");
		byType[key.slice(0, at)]?.push(key.slice(at + 1));
	}
	const [users, shadows, guests] = await Promise.all([
		byType.user?.length
			? db.user.findMany({
					where: { id: { in: byType.user } },
					select: { id: true, name: true, avatarPath: true },
				})
			: [],
		byType.shadow?.length
			? db.shadowProfile.findMany({
					where: { id: { in: byType.shadow } },
					select: { id: true, name: true },
				})
			: [],
		byType.guest?.length
			? db.guestSession.findMany({
					where: { id: { in: byType.guest } },
					select: { id: true, name: true },
				})
			: [],
	]);
	const out = new Map<string, Who>();
	if (byType.user?.includes(DELETED_USER_SENTINEL))
		out.set(personKeyOf("user", DELETED_USER_SENTINEL), {
			name: DELETED_USER_NAME,
			imageUrl: null,
		});
	for (const id of byType.shadow?.filter(isDeletedShadow) ?? [])
		out.set(personKeyOf("shadow", id), {
			name: DELETED_SHADOW_NAME,
			imageUrl: null,
		});
	for (const u of users)
		out.set(personKeyOf("user", u.id), {
			name: u.name ?? "",
			imageUrl: u.avatarPath ? `/api/images/${u.avatarPath}` : null,
		});
	for (const s of shadows)
		out.set(personKeyOf("shadow", s.id), { name: s.name, imageUrl: null });
	const guestById = new Map(guests.map((g) => [g.id, g]));
	for (const id of byType.guest ?? [])
		out.set(personKeyOf("guest", id), {
			name: guestNameOf(guestById.get(id)),
			imageUrl: null,
		});
	return out;
}
