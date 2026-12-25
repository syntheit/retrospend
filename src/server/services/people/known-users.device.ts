/** known-users.sql.ts on a phone. */
import type * as sql from "./known-users.sql";

export const knownUserIds: typeof sql.knownUserIds = async (tx, userId) => {
	const me = { participantType: "user", participantId: userId } as const;
	const them = {
		where: { participantType: "user", participantId: { not: userId } },
		select: { participantId: true },
	} as const;
	const [splits, projects] = [
		await tx.sharedTransaction.findMany({
			where: { splitParticipants: { some: me } },
			select: { splitParticipants: them },
		}),
		await tx.project.findMany({
			where: { participants: { some: me } },
			select: { participants: them },
		}),
	];
	const ids = new Set([
		...splits.flatMap((s) => s.splitParticipants.map((p) => p.participantId)),
		...projects.flatMap((p) => p.participants.map((x) => x.participantId)),
	]);
	const held = await tx.user.findMany({
		where: { id: { in: [...ids] } },
		select: { id: true },
	});
	return held.map((u) => u.id);
};
