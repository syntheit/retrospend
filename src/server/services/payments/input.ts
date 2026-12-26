/**
 * Transport schemas of the payment procedures. Amounts and rates are decimal
 * strings, never floats: the server turns them into minor units.
 */
import {
	currencyCodeSchema,
	entryDaySchema,
	userTextOrEmpty,
} from "@retrospend/api-contract/common";
import { z } from "zod";

const decimal = z
	.string()
	.regex(/^\d{1,13}(\.\d{1,8})?$/, "Enter an amount like 1234.56");

export const participantRefSchema = z.object({
	participantType: z.enum(["user", "guest", "shadow"]),
	participantId: z.string().min(1),
});

export const recordPaymentSchema = z.object({
	person: participantRefSchema,
	direction: z.enum(["outgoing", "incoming"]),
	currency: currencyCodeSchema,
	/** null pays everything. */
	amount: decimal.nullable(),
	rateType: z.string().min(1).max(32).nullish(),
	customRate: z
		.object({ rate: decimal, currency: currencyCodeSchema })
		.nullish(),
	paymentMethod: userTextOrEmpty("payment.method", 191).nullish(),
	paidOn: entryDaySchema.nullish(),
	note: userTextOrEmpty("payment.note", 500).nullish(),
	applyTo: z
		.array(
			z.object({
				/** A project id, or null for Outside projects; omitted = every scope. */
				scope: z.string().min(1).nullable().optional(),
				currency: currencyCodeSchema.optional(),
			}),
		)
		.max(50)
		.optional(),
	allowOverpay: z.boolean().optional(),
	/** The amount is the Everything the sheet showed; refused if that moved. */
	everything: z.boolean().optional(),
	matchClaimId: z.string().min(1).nullish(),
	/** A client-made id: ids are made where the data is made, so offline works. */
	id: z.uuid().optional(),
	differentPayment: z.boolean().optional(),
});

export const confirmPaymentSchema = z.object({
	/** The payment id, or the id of one of its settlement rows. */
	paymentId: z.string().min(1),
	paymentMethod: userTextOrEmpty("payment.method", 191).nullish(),
	paidOn: entryDaySchema.nullish(),
	amount: decimal.nullish(),
});
