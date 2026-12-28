/**
 * A password the operator hands over (the admin reset, scripts/one-time-password.ts)
 * gets its person in although strangers have used up the guesses at the account
 * (sign-in-tries.ts). The reset ended every session, so nothing else is left
 * that the person is known by.
 *
 * The pass is good for one right password, from anywhere, and is spent by it.
 * It is looked at before anything is counted, so somebody guessing without end
 * has each guess held against it. That gives them nothing:
 * - It stands only for a password the server made, 96 random bits
 *   (`ServerMadeCredential`). A million guesses a second for all 7 days find it
 *   with a chance below 1 in 10^17.
 * - It names the stored row it was left with. Any other password, above all one
 *   a person chose, leaves it dead, whoever wrote it.
 * - A wrong guess is counted and refused as before, so the answers do not say
 *   that there is a pass.
 */
import { createHash } from "node:crypto";
import { isSignInSecret } from "@retrospend/crypto";
import { db } from "~/server/db";
import type { Prisma } from "~prisma";
import { normalizeEmail } from "../protection-keys/prelogin";
import { formOf, type ServerMadeCredential, verify } from "./credential";

const PASS_MS = 7 * 24 * 60 * 60_000;

const nameOf = (userId: string) => `sign-in-pass:${userId}`;
const markOf = (row: string) => createHash("sha256").update(row).digest("hex");

/** In the transaction that stores `row`. An older pass of the account goes. */
export async function leaveSignInPass(
	tx: Pick<Prisma.TransactionClient, "verification">,
	userId: string,
	row: ServerMadeCredential,
): Promise<void> {
	const identifier = nameOf(userId);
	await tx.verification.deleteMany({ where: { identifier } });
	await tx.verification.create({
		data: {
			identifier,
			value: markOf(row),
			expiresAt: new Date(Date.now() + PASS_MS),
		},
	});
}

/** Whose pass this was, now spent; null when the password is wrong or there is none. */
export async function spendSignInPass(
	email: string,
	password: string,
): Promise<string | null> {
	const account = await db.account.findFirst({
		where: {
			providerId: "credential",
			user: { email: normalizeEmail(email) },
		},
		select: { userId: true, password: true },
	});
	if (!account?.password) return null;
	const row = account.password;
	// Any other row or text costs a slow hash, and a pass goes with neither.
	if (formOf(row) !== "argon2id" || !isSignInSecret(password)) return null;
	if (!(await verify({ hash: row, password }))) return null;
	const { count } = await db.verification.deleteMany({
		where: {
			identifier: nameOf(account.userId),
			value: markOf(row),
			expiresAt: { gt: new Date() },
		},
	});
	return count > 0 ? account.userId : null;
}
