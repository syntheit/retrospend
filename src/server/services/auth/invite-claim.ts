/**
 * Who may sign up with an invite code. better-auth asks before it makes the
 * account and tells us after, in two steps of its own, so between them the
 * code is held for the address that signs up: a second person is refused
 * before any account of theirs exists.
 *
 * A sign-up that fails in between leaves only the hold. The same address may
 * try again at once, since it can become one account only; anybody else once
 * HOLD_MS are over. A hold whose address did become an account (the server
 * stopped before it could say so) is settled for that account instead.
 *
 * Holds are rows of better-auth's `verification` table, which it empties of
 * what has expired by itself: a hold does not expire, or a code whose account
 * was never noted would be free again. It goes when the code is settled, taken
 * by somebody else, or deleted.
 */
import { db } from "~/server/db";
import { keyedHash } from "~/server/lib/keyed-hash";
import type { Prisma } from "~prisma";

/** Longer than any sign-up takes. */
const HOLD_MS = 2 * 60_000;
const NEVER = new Date("9999-12-31T00:00:00Z");

/** The address itself is not kept: a sign-up that failed leaves its hold behind. */
const holderOf = (email: string) => keyedHash("inviteHold", email);
const holdOf = (inviteId: string) => `invite-hold:${inviteId}`;

/** Holds the code for `email`. False when it is used, over, withdrawn, unknown or held for somebody else. */
export async function holdInvite(
	code: string,
	email: string,
	now = new Date(),
): Promise<boolean> {
	return db.$transaction(async (tx) => {
		await tx.$queryRaw`SELECT 1 FROM "invite_code" WHERE "code" = ${code} FOR UPDATE`;
		const invite = await tx.inviteCode.findFirst({
			where: {
				code,
				isActive: true,
				usedById: null,
				OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
			},
			select: { id: true },
		});
		if (!invite) return false;
		const identifier = holdOf(invite.id);
		const hold = await tx.verification.findFirst({ where: { identifier } });
		if (hold && hold.value !== holderOf(email)) {
			if (now.getTime() - hold.createdAt.getTime() < HOLD_MS) return false;
			// Its account would have been made within the hold.
			const made = await tx.user.findMany({
				where: {
					createdAt: {
						gte: hold.createdAt,
						lt: new Date(hold.createdAt.getTime() + HOLD_MS),
					},
				},
				select: { id: true, email: true },
			});
			const holder = made.find((u) => holderOf(u.email) === hold.value);
			if (holder) {
				await settle(tx, code, holder);
				return false;
			}
		}
		await tx.verification.deleteMany({ where: { identifier } });
		await tx.verification.create({
			data: {
				identifier,
				value: holderOf(email),
				createdAt: now,
				expiresAt: NEVER,
			},
		});
		return true;
	});
}

/** Once an invite code is deleted: its hold goes too. */
export async function forgetHold(inviteId: string): Promise<void> {
	await db.verification.deleteMany({
		where: { identifier: holdOf(inviteId) },
	});
}

/** The account exists: the code is its own for good. False when it was not free any more. */
export const settleInvite = (
	code: string,
	user: { id: string; email: string },
): Promise<boolean> => db.$transaction((tx) => settle(tx, code, user));

async function settle(
	tx: Prisma.TransactionClient,
	code: string,
	user: { id: string; email: string },
): Promise<boolean> {
	const { count } = await tx.inviteCode.updateMany({
		where: { code, usedById: null, isActive: true },
		data: { usedById: user.id, usedAt: new Date(), isActive: false },
	});
	// This address has its account: what it held elsewhere is free.
	await tx.verification.deleteMany({
		where: {
			identifier: { startsWith: holdOf("") },
			value: holderOf(user.email),
		},
	});
	return count === 1;
}
