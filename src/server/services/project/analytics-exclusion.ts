import { TRPCError } from "@trpc/server";
import type { PrismaClient } from "~prisma";
import type { ProjectActor } from "./types";

/** The caller's own "leave this project out of my analytics" switch: a column of their own row, so a protected account's phone runs this too. */
export async function setAnalyticsExclusion(
	db: PrismaClient,
	{ userId }: ProjectActor,
	projectId: string,
	exclude: boolean,
) {
	const updated = await db.projectParticipant.updateMany({
		where: { projectId, participantType: "user", participantId: userId },
		data: { excludeFromAnalytics: exclude },
	});
	if (updated.count === 0) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "You are not a participant in this project",
		});
	}
	return { excludeFromAnalytics: exclude };
}
