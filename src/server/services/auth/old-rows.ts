/**
 * How many accounts still sign in with the typed password. The server logs it
 * at each start: the release that drops the old form can go out once it is 0.
 */
import { db } from "~/server/db";
import { OLD_FORM } from "./credential";

export async function countOldSignIns(): Promise<number> {
	const [row] = await db.$queryRaw<{ count: number }[]>`
		SELECT count(*)::int AS "count" FROM "account"
		WHERE "providerId" = 'credential' AND "password" ~ ${OLD_FORM}`;
	return row?.count ?? 0;
}

/** Logs the count and nothing else. A failed read never stops the start. */
export async function logOldSignIns(): Promise<void> {
	try {
		console.log(
			`[sign-in] accounts that still sign in with the typed password: ${await countOldSignIns()}`,
		);
	} catch {
		console.error("[sign-in] could not count the accounts that have not moved");
	}
}
