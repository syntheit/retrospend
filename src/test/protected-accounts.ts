/**
 * A pg test file leaves no protected account behind. The database takes no
 * plain row of one, so a later file in the same worker that writes to every
 * account would fail for it. pg-env.ts holds every file to this.
 */
import { afterAll } from "vitest";

/** Turns protection off for every account in this worker's database, and answers how many had it on. */
export async function putProtectionOff(): Promise<number> {
	const { db } = await import("~/server/db");
	return db.$executeRaw`
		UPDATE "user" SET "protectionState" = 'OFF' WHERE "protectionState" <> 'OFF'`;
}

/** For a file that makes protected accounts: once it is done, they are ordinary ones. */
export function endsWithProtectionOff(): void {
	afterAll(async () => {
		await putProtectionOff();
	});
}
