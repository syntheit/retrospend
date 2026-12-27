import { TRPCError } from "@trpc/server";
import type { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/** What every link that cannot be used answers. */
const linkNotValid = () =>
	new TRPCError({
		code: "NOT_FOUND",
		message: "This invite link is no longer valid",
	});

/**
 * Validates a project invite (magic) link. Throws NOT_FOUND for every invalid
 * state (revoked / expired / max uses) so callers can't enumerate links.
 *
 * `allowUsedUp` skips the max-uses check. Use it only for follow-up steps of a
 * registration that already consumed a use (for example linking a guest who
 * just joined through a single-use link to a ghost); revocation and expiry
 * still apply.
 */
export function validateLinkOrThrow(
	link: {
		isActive: boolean;
		expiresAt: Date | null;
		maxUses: number | null;
		useCount: number;
	},
	options: { allowUsedUp?: boolean } = {},
): void {
	if (!link.isActive) {
		throw linkNotValid();
	}
	if (link.expiresAt !== null && link.expiresAt < new Date()) {
		throw linkNotValid();
	}
	if (
		!options.allowUsedUp &&
		link.maxUses !== null &&
		link.useCount >= link.maxUses
	) {
		throw linkNotValid();
	}
}

declare const held: unique symbol;
/** A link whose row this transaction holds until it ends (`holdLink`). */
export type HeldLink = Prisma.MagicLinkGetPayload<object> & {
	readonly [held]: true;
};

/**
 * Locks the link and reads it: whoever else uses, changes or revokes it waits,
 * and then sees what this transaction left. Take it before anything that points
 * at the link is written.
 */
export async function holdLink(tx: Tx, id: string): Promise<HeldLink> {
	await tx.$queryRaw`SELECT 1 FROM "magic_link" WHERE "id" = ${id} FOR UPDATE`;
	const link = await tx.magicLink.findUnique({ where: { id } });
	if (!link) throw linkNotValid();
	return link as HeldLink;
}

/**
 * Takes one use of the link, or answers that it is no longer valid. Only a held
 * link has its real count of uses, so two people never share the last one.
 */
export async function spendLinkUse(tx: Tx, link: HeldLink): Promise<void> {
	validateLinkOrThrow(link);
	await tx.magicLink.update({
		where: { id: link.id },
		data: { useCount: { increment: 1 } },
	});
}
