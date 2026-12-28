/**
 * A phone app's session of a seeded account, written straight to Postgres, so
 * a spec can call /api/v1 as the phone does (a bearer, no cookie) without
 * another sign-in counted by the limit (constants.ts). The account also gets a
 * collection key, which POST /vault/writes looks up; the server never opens
 * one, so its bytes only have the right shape.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { E2E_AUTH_SECRET, E2E_DATABASE_URL } from "../constants";
import { assertE2eDatabase } from "../db-guard";

export interface PhoneSession {
	userId: string;
	/** As the phone holds it: the session's token with the server's signature. */
	token: string;
	/** The id of the collection key the account's records are sealed under. */
	keyId: Uint8Array;
}

export async function phoneSession(email: string): Promise<PhoneSession> {
	assertE2eDatabase(E2E_DATABASE_URL);
	const pool = new Pool({ connectionString: E2E_DATABASE_URL });
	const token = randomBytes(24).toString("hex");
	const keyId = Uint8Array.from(randomBytes(16));
	try {
		const { rows } = await pool.query<{ id: string }>(
			`SELECT "id" FROM "user" WHERE "email" = $1`,
			[email],
		);
		const userId = rows[0]?.id;
		if (!userId) throw new Error(`Phone session: no account ${email}`);
		await pool.query(
			`INSERT INTO "session" ("id", "token", "userId", "expiresAt", "updatedAt", "scopes", "clientId")
			 VALUES ($1, $2, $3, now() + interval '1 day', now(), $4, 'retrospend-mobile')`,
			[
				randomUUID(),
				token,
				userId,
				"read write:expenses write:money write:settings admin",
			],
		);
		await pool.query(
			`INSERT INTO "protection_key_wrap" ("id", "userId", "role", "targetId", "wrapped")
			 VALUES ($1, $2, 'collection-key', $3, $4)`,
			[
				randomUUID(),
				userId,
				Buffer.from(keyId).toString("hex"),
				Buffer.concat([Buffer.from([1, 1]), Buffer.alloc(72, 1)]),
			],
		);
		const signature = createHmac("sha256", E2E_AUTH_SECRET)
			.update(token)
			.digest("base64");
		return { userId, token: `${token}.${signature}`, keyId };
	} finally {
		await pool.end();
	}
}
