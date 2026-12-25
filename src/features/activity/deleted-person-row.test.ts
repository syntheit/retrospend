/**
 * Names on a finished Activity row, from the server's shape to the words on
 * screen: a person's first name, and a deleted person's stand-in whole. "Lucía
 * paid", never "Deleted paid".
 */
import {
	type ActivityRowInputs,
	activityRowsFrom,
	rowKeyFromEntryId,
} from "@retrospend/domain/activity-rows";
import {
	DELETED_GUEST_NAME,
	DELETED_SHADOW_NAME,
	DELETED_USER_NAME,
} from "@retrospend/domain/person-name";
import { type ComponentProps, createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { RowList } from "~/components/rows/row";
import { TransactionRow } from "~/components/rows/transaction-row";
import { render } from "~/components/ui/__tests__/render";
import { toTransactionVM } from "./to-vm";

const DAY = new Date("2026-12-01T12:00:00Z");
const me = { participantType: "user", participantId: "me" };
const them = { participantType: "guest", participantId: "g" };

function rows(name: string) {
	const inputs: ActivityRowInputs = {
		personal: [],
		shares: [
			{
				shareAmount: "15",
				verificationStatus: "ACCEPTED",
				transaction: {
					id: "dinner",
					description: "Dinner",
					amount: "30",
					currency: "USD",
					exchangeRate: null,
					date: DAY,
					paidByType: them.participantType,
					paidById: them.participantId,
					createdByType: "user",
					createdById: "me",
					isLocked: false,
					projectId: null,
					project: null,
					category: null,
					splitParticipants: [me, them],
				},
			},
		],
		payments: [
			{ id: "sent", from: me, to: them },
			{ id: "received", from: them, to: me },
		].map(({ id, from, to }) => ({
			id,
			paymentGroupId: null,
			currency: "USD",
			amount: "10",
			status: "CONFIRMED",
			initiatedAt: DAY,
			fromParticipantType: from.participantType,
			fromParticipantId: from.participantId,
			toParticipantType: to.participantType,
			toParticipantId: to.participantId,
			project: null,
		})),
		who: {
			"user:me": { name: "Mia Paz", imageUrl: null },
			"guest:g": { name, imageUrl: null },
		},
		roles: {},
		rateRows: {},
	};
	return activityRowsFrom(
		["shared:dinner", "payment:sent|USD", "payment:received|USD"].map(
			rowKeyFromEntryId,
		),
		inputs,
		{ userId: "me", timeZone: "UTC", rates: { home: "USD", homeRate: 1 } },
	);
}

function drawn(row: ReturnType<typeof rows>[number]) {
	const tx = toTransactionVM(row, (p) =>
		p.direction === "sent"
			? `You paid ${p.counterparty}`
			: `${p.counterparty} paid you`,
	);
	const list = { variant: "flat" } as ComponentProps<typeof RowList>;
	return render(h(RowList, list, h(TransactionRow, { tx })))
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ");
}

describe("names on a finished row", () => {
	it.each([
		["Lucía Fernández", "Lucía"],
		[DELETED_GUEST_NAME, DELETED_GUEST_NAME],
		[DELETED_USER_NAME, DELETED_USER_NAME],
		[DELETED_SHADOW_NAME, DELETED_SHADOW_NAME],
	])("%s reads %s", (name, short) => {
		const [dinner, sent, received] = rows(name);
		if (!dinner || !sent || !received) throw new Error("a row is missing");
		expect(dinner.payerName).toBe(short);
		expect(sent.payment?.counterparty).toBe(short);
		expect(received.payment?.counterparty).toBe(short);
		expect(drawn(dinner)).toContain(` ${short} paid `);
		expect(drawn(sent)).toContain(`You paid ${short} `);
		expect(drawn(received)).toContain(` ${short} paid you`);
	});
});
