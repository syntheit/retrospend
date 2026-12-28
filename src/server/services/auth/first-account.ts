import { db } from "~/server/db";

/**
 * Makes the first account of a server its admin, and says whether this one is
 * it. Two people can sign up at once on an empty server, so the question is
 * asked one at a time, and by who came first, not by how many there are: with a
 * count both see two accounts and nobody is the admin. A server that has
 * accounts and no admin never makes a new one its admin: that would be a gift to
 * whoever signs up next (docs/self-hosting.md, "Letting one person back in").
 */
export async function claimFirstAccount(userId: string): Promise<boolean> {
	return db.$transaction(async (tx) => {
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('first-account'))`;
		const first = await tx.user.findFirst({
			orderBy: [{ createdAt: "asc" }, { id: "asc" }],
			select: { id: true },
		});
		const admin = await tx.user.findFirst({
			where: { role: "ADMIN" },
			select: { id: true },
		});
		if (first?.id !== userId || admin) return false;
		await tx.user.update({
			where: { id: userId },
			data: { role: "ADMIN" },
			select: { id: true },
		});
		return true;
	});
}
