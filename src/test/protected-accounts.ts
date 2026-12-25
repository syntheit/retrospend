/**
 * A pg test file leaves no protected account behind. The database takes no
 * plain row of one, so a later file in the same worker that writes to every
 * account would fail for it. pg-env.ts holds every file to this.
 */
import { afterAll } from "vitest";
import type { PrismaClient } from "~prisma";

/** Turns protection off for every account in this worker's database, and answers how many had it on. */
export async function putProtectionOff(): Promise<number> {
	// The worker's own client (pg-env.ts), not `~/server/db`: a file may put a
	// phone's database in that module's place.
	const { prisma } = globalThis as unknown as { prisma: PrismaClient };
	return prisma.$executeRaw`
		UPDATE "user" SET "protectionState" = 'OFF' WHERE "protectionState" <> 'OFF'`;
}

/** For a file that makes protected accounts: once it is done, they are ordinary ones. */
export function endsWithProtectionOff(): void {
	afterAll(async () => {
		await putProtectionOff();
	});
}
