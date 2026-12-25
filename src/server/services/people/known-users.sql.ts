/** The accounts a person has something to do with. known-users.device.ts is the twin. */
import type { Prisma } from "~prisma";

/** The other users on a shared expense or in a project with this person. */
export async function knownUserIds(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<string[]> {
	const rows = await tx.$queryRaw<{ id: string }[]>`
		SELECT u."id" FROM "user" u
		WHERE u."id" <> ${userId}
			AND (
				EXISTS (
					SELECT 1 FROM "split_participant" me
					JOIN "split_participant" them ON them."transactionId" = me."transactionId"
					WHERE me."participantType" = 'user' AND me."participantId" = ${userId}
						AND them."participantType" = 'user' AND them."participantId" = u."id")
				OR EXISTS (
					SELECT 1 FROM "project_participant" me
					JOIN "project_participant" them ON them."projectId" = me."projectId"
					WHERE me."participantType" = 'user' AND me."participantId" = ${userId}
						AND them."participantType" = 'user' AND them."participantId" = u."id")
			)`;
	return rows.map((r) => r.id);
}
