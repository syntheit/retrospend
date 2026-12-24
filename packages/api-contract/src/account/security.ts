import * as z from "zod";
import { v1 } from "../common/meta";
import { idParamsSchema, idSchema, okSchema, timestampSchema } from "../core";
import { CREDENTIAL_TEXT } from "../keys";
import {
	PASSWORD_MAX_LENGTH,
	PASSWORD_MIN_LENGTH,
	PASSWORD_PATTERN,
} from "./password-rules";

const TAG = ["Account"];

/** The digits of an authenticator (two-factor) code: the one place every screen and schema takes it from. */
export const TWO_FACTOR_CODE_LENGTH = 6;

/**
 * One schema for every new password the server accepts: a credential text
 * (keys/index.ts), or, until every client sends that, typed text that meets the
 * rules (password-rules.ts). Whether typed text is still taken is the server's
 * (services/auth/typed-new-password.ts); when it is not, this becomes
 * `credentialTextSchema`.
 */
export const newPasswordSchema = z
	.string()
	.min(PASSWORD_MIN_LENGTH)
	.max(PASSWORD_MAX_LENGTH)
	.regex(
		new RegExp(`${CREDENTIAL_TEXT.source}|${PASSWORD_PATTERN.source}`),
		"Use a lowercase and an uppercase letter and a number",
	)
	.meta({
		description:
			"The new sign-in secret and how it was derived: rsc1:argon2id:<memoryKiB>:<passes>:<salt>:<secret>, with a fresh 16-byte salt and the 32-byte auth key as base64url. Only 65536 KiB with 3 passes is accepted. An account that still signs in with a typed password may also send typed text for now: 8 or more characters with a lowercase and an uppercase letter and a number.",
	});

/** The current password as a client sends it: the derived secret, or typed text for an account that has not moved. */
export const currentPasswordSchema = z
	.string()
	.min(1)
	.max(PASSWORD_MAX_LENGTH)
	.meta({
		description:
			"What signs you in: the sign-in secret derived with the values of POST /auth/prelogin, or the typed password when prelogin answers old. Typed text on an account that has moved is 400 typed_password_refused and spends no try.",
	});

export const changePasswordSchema = z
	.object({
		currentPassword: currentPasswordSchema,
		newPassword: newPasswordSchema,
	})
	.meta({ id: "ChangePassword" });

export const changePasswordResultSchema = z
	.object({
		/** How many other sessions the change signed out. */
		signedOut: z.int().min(0),
	})
	.meta({ id: "ChangePasswordResult" });

/** Who made a session: the web app, the Expo app, or a device-authorized client. */
export const SESSION_KINDS = ["web", "mobile", "device"] as const;

export const signedInSessionSchema = z
	.object({
		id: idSchema,
		kind: z.enum(SESSION_KINDS),
		/** The device client id (retrospend-cli) or the Expo app's; null for the web. */
		clientId: z.string().nullable(),
		/** The user agent it signed in with, to tell sessions apart. */
		userAgent: z.string().nullable(),
		/** The session this request came with. */
		current: z.boolean(),
		createdAt: timestampSchema,
		lastUsedAt: timestampSchema,
	})
	.meta({ id: "SignedInSession" });

export type SignedInSessionDto = z.infer<typeof signedInSessionSchema>;

export const signedInSessionsSchema = z
	.object({ items: z.array(signedInSessionSchema) })
	.meta({ id: "SignedInSessions" });

/**
 * Password and sessions. Only the person's own sign-in may use them (scope
 * `account:security`, like `account:delete`): no API key or device session
 * holds it. Two-factor stays on the web, where better-auth runs it.
 */
export const accountSecurityContract = {
	changePassword: v1
		.route({
			method: "POST",
			path: "/me/password",
			operationId: "changeMyPassword",
			tags: TAG,
			summary: "Change your password",
			description:
				"Needs the current password, every time (5 tries per session and 20 per account in 15 minutes, then 429). Signs out every other session; the one making the change stays signed in.",
		})
		.meta({ scope: "account:security", event: "user.password_changed" })
		.input(changePasswordSchema)
		.output(changePasswordResultSchema),
	sessions: v1
		.route({
			method: "GET",
			path: "/me/sessions",
			operationId: "listMySessions",
			tags: TAG,
			summary: "Where you are signed in, most recently used first",
			description:
				"Web, app and device sessions that have not expired. No token is ever returned.",
		})
		.meta({ scope: "account:security" })
		.output(signedInSessionsSchema),
	endSession: v1
		.route({
			method: "DELETE",
			path: "/me/sessions/{id}",
			operationId: "endMySession",
			tags: TAG,
			summary: "Sign out one of your sessions",
			description:
				"Its token stops working on its next request. The session making the request is refused: sign out instead.",
		})
		.meta({ scope: "account:security", event: "user.session_ended" })
		.input(idParamsSchema)
		.output(okSchema),
};
