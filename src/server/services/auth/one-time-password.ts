/**
 * What scripts/one-time-password.ts does: gives one account a password the
 * server makes, for a person nobody else can let back in (a sole admin with no
 * email set up), or, in the old form, for one who must sign in to an older
 * image. It goes through the same write as the admin reset, so every session
 * and pending reset link of the account ends.
 *
 * An account with protection keys, or with protection on, is refused under the
 * credential lock (settleKeysForReset): a new password cannot open its keys.
 */
import { TRPCError } from "@trpc/server";
import { db } from "~/server/db";
import { generatePassword } from "~/server/lib/generate-password";
import { resetPasswordHash } from "../account-security.service";
import { normalizeEmail } from "../protection-keys/prelogin";
import { oldCredential, serverMadeCredential } from "./credential";

/** Returns the password. The caller shows it once; it is stored and logged nowhere. */
export async function setOneTimePassword(input: {
	email: string;
	/** `old` only for going back to an image that does not know the new form. */
	form: "argon2id" | "old";
}): Promise<string> {
	const user = await db.user.findUnique({
		where: { email: normalizeEmail(input.email) },
		select: { id: true },
	});
	if (!user)
		throw new TRPCError({ code: "NOT_FOUND", message: "No such account" });
	const password = generatePassword();
	await resetPasswordHash({
		userId: user.id,
		hashed: await (input.form === "old"
			? oldCredential(password)
			: serverMadeCredential(password)),
		by: { kind: "script" },
		whenNoCredential: "not_found",
	});
	await db.eventLog.create({
		data: {
			eventType: "PASSWORD_RESET",
			userId: user.id,
			metadata: { reason: "owner_script" },
		},
	});
	return password;
}
