import * as z from "zod";
import { v1 } from "../common/meta";
import { scopeSchema } from "../common/scopes";
import { numberFormatSchema } from "../settings/schemas";

export const AUTH_METHODS = [
	"password",
	"totp",
	"bearer",
	"apiKey",
	"deviceAuthorization",
] as const;

export const PUSH_TRANSPORTS = ["apns", "fcm", "unifiedpush"] as const;

export const serverInfoSchema = z
	.object({
		name: z.literal("Retrospend"),
		version: z.string().meta({ examples: ["0.5.0"] }),
		apiVersion: z.literal("v1"),
		minClientVersion: z.string().meta({
			description: "Older app builds must ask the user to update.",
		}),
		features: z
			.object({
				advancedProtection: z.boolean().meta({
					description:
						"Whether this server offers turning on Advanced protection. Accounts that already have it sign in the same way whatever this says.",
				}),
				autoPost: z.boolean().meta({
					description:
						"Whether this server's recurring auto-post is on (RECURRING_AUTO_POST, or on in production when unset). Instance setting, the same for every caller. An app that posts due recurring expenses itself posts only when this is true.",
				}),
				autoConfirm: z.boolean().optional().meta({
					description:
						"Whether POST /recurring/{id}/confirm takes `auto` (contract 1.13.0), which an app that posts recurring income itself needs: a server before 1.13.0 leaves this out and would run such a confirm as a person's income confirm. An app plans recurring income only when this is true.",
				}),
				wealthWrites: z.boolean().optional().meta({
					description:
						"Whether account and transfer writes take the client-made ids (contract 1.15.0), `expectedVersion` and `expectedBalance` (1.14.0), and PUT /accounts/{id} answers the ids it used (1.16.0). A server before 1.16.0 leaves this out and ignores ids it does not know. An app books and queues these writes on the device only when this is true.",
				}),
				accountEdits: z.boolean().optional().meta({
					description:
						"Whether PUT /accounts/{id} may leave out `name` and `balance`, which then stay as they are (contract 1.25.0). A server before that leaves this out and refuses such a body.",
				}),
				categoryWrites: z.boolean().optional().meta({
					description:
						"Whether category writes take a client-made id (contract 1.18.0), `expectedVersion` on PATCH (409 category_changed), and answer undo tokens. A server before 1.18.0 leaves this out and ignores an id it does not know. An app books and queues these writes on the device only when this is true.",
				}),
				envelopeEdits: z.boolean().optional().meta({
					description:
						"Whether envelope edits take `expectedVersion` (contract 1.20.0: set a target, update, and the undo of either; 409 budget_envelope_changed, and budget_undo_newer_first for an undo with a newer edit on top: 400 on a plain undo, 409 on an undo token) and answer the envelope's `version`, which the sync envelope row carries too. A server before 1.20.0 leaves this out. An app books and queues these edits on the device only when this is true.",
				}),
				budgetMoves: z.boolean().optional().meta({
					description:
						"Whether a refused budget write answers a stable `reason` (contract 1.19.0: budget_month_closed, budget_over_cap with `availableMinor`, budget_id_reused, budget_already_undone, and the rest). A server before 1.19.0 leaves this out and answers these refusals with `code` alone. An app books and queues assign, move and cover on the device only when this is true.",
				}),
				sendsEmail: z.boolean().optional().meta({
					description:
						"Whether this server can send email (contract 1.28.0). False means a forgotten password cannot be recovered on a protected account. A server before 1.28.0 leaves this out, which says nothing either way.",
				}),
			})
			.meta({ description: "Optional server capabilities." }),
		auth: z.object({
			methods: z.array(z.enum(AUTH_METHODS)),
			signUp: z.enum(["open", "inviteOnly"]),
		}),
		push: z.object({
			transports: z.array(z.enum(PUSH_TRANSPORTS)).meta({
				description:
					"The transports this server can send through. Empty when no push sender is configured.",
			}),
			vapidPublicKey: z.string().optional().meta({
				description:
					"The server's VAPID public key (base64url). Present with unifiedpush: the app gives it to the distributor as the application server key.",
			}),
		}),
	})
	.meta({ id: "ServerInfo" });

export type ServerInfo = z.infer<typeof serverInfoSchema>;

/**
 * The credential behind a request, from the session itself rather than the
 * transport: the web app, the mobile app, a device-authorized client or an
 * API key.
 */
export const PRINCIPAL_KINDS = ["web", "mobile", "device", "apiKey"] as const;

export const principalSchema = z
	.object({
		kind: z.enum(PRINCIPAL_KINDS),
		scopes: z.array(scopeSchema),
		expiresAt: z.iso.datetime({ offset: true }).nullable(),
		clientId: z.string().nullable(),
	})
	.meta({ id: "Principal" });

export const meSchema = z
	.object({
		id: z.string(),
		email: z.string(),
		username: z.string(),
		name: z.string(),
		image: z.string().nullable(),
		/** The uploaded picture, else the sign-in provider's (image), else null. */
		avatarUrl: z.string().nullable(),
		role: z.enum(["USER", "ADMIN"]),
		homeCurrency: z.string(),
		defaultCurrency: z.string(),
		fiscalMonthStartDay: z.int().min(1).max(28),
		language: z.string(),
		/** How amounts read: the symbol style and the number marks (null follows the language). */
		currencySymbolStyle: z.enum(["native", "standard"]),
		numberFormat: numberFormatSchema.nullable(),
		emailVerified: z.boolean(),
		twoFactorEnabled: z.boolean(),
		/** Whether invite codes are on for members: the setting the web's Invite codes entry follows. */
		canInvite: z.boolean(),
		protection: z.enum(["ON", "OFF"]).optional().meta({
			description:
				"Whether Advanced protection is on. Only the web and mobile apps' own sessions get it: absent for an API key or an authorized device.",
		}),
		createdAt: z.iso.datetime({ offset: true }),
		principal: principalSchema,
	})
	.meta({ id: "Me" });

export type Me = z.infer<typeof meSchema>;

export const platformContract = {
	serverInfo: v1
		.route({
			method: "GET",
			path: "/server-info",
			operationId: "getServerInfo",
			tags: ["Platform"],
			summary: "What this server is and supports",
			description:
				"Public. Clients probe it when connecting to a server URL. The features reflect the caller when it sends credentials.",
		})
		.meta({ scope: "public" })
		.output(serverInfoSchema),
	me: v1
		.route({
			method: "GET",
			path: "/me",
			operationId: "getMe",
			tags: ["Platform"],
			summary: "The signed-in user and the credential in use",
		})
		.meta({ scope: "read" })
		.output(meSchema),
};
