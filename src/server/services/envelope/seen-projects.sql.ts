/**
 * Projects the person was taken off without the budget being told. That is a
 * phone's case (seen-projects.device.ts): the server keeps where a project
 * counted while it takes somebody off (project-routes.ts, keepClosesOf).
 */
import type { RouteSetting } from "@retrospend/domain/envelope/closed-projects";
import type { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/** Memberships that are gone since the last look, with where each counted. None here. */
export async function goneProjects(
	_tx: Tx,
	_userId: string,
	_bookId: string,
): Promise<RouteSetting[]> {
	return [];
}

/**
 * Notes where the person's memberships count now. Here it takes out what a
 * phone noted before protection was turned off: from then on it gets old.
 */
export async function seeProjects(
	tx: Tx,
	_userId: string,
	bookId: string,
): Promise<void> {
	await tx.$executeRaw`
		UPDATE budget_book SET "leftProjects" = NULLIF("leftProjects" - 'seen', '{}'::jsonb)
		WHERE id = ${bookId} AND "leftProjects" ? 'seen'`;
}
