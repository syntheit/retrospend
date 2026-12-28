/**
 * Seeds one database for the Maestro runs (apps/mobile/maestro/server.sh):
 *
 *   pnpm exec tsx e2e/fixtures/seed-maestro.ts postgresql://.../rs_e2e_template
 *
 * Same personas and ledger as the web e2e (seed.ts), with another guard
 * (../maestro-db-guard.ts), and the personas already moved to derived sign-ins:
 * the web's flows move them, and the app signs in to no account that has not.
 * The schema must be migrated already.
 */
import { Pool } from "pg";
import { newCredential } from "~/server/services/auth/credential";
import { assertMaestroDatabase } from "../maestro-db-guard";
import { newPasswordText } from "./credentials";
import { SEED_USERS } from "./personas";
import { seedE2eDatabase } from "./seed";

async function moveSignIns(url: string): Promise<void> {
	assertMaestroDatabase(url);
	const pool = new Pool({ connectionString: url });
	try {
		for (const user of SEED_USERS)
			await pool.query(
				`UPDATE "account" SET "password" = $1 WHERE "providerId" = 'credential' AND "userId" = $2`,
				[newCredential(await newPasswordText(user.password)), user.id],
			);
	} finally {
		await pool.end();
	}
}

async function main(): Promise<void> {
	const url = process.argv[2];
	if (!url) throw new Error("usage: seed-maestro.ts <database url>");
	await seedE2eDatabase(url, undefined, assertMaestroDatabase);
	await moveSignIns(url);
	console.log("seeded");
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
