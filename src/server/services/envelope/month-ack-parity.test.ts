/**
 * The server's "Done" (summary.service.ts acknowledgeMonth) and the domain's
 * `mergeAck`, which a device's sealed ack record runs, are one rule written in
 * two places. This runs both over every combination of a stored ack (none, 1, 2,
 * 3), a revision asked for (1 to 4) and a close revision (1 to 3), and holds the
 * outcome equal: the kept revision, the time, and which are refused.
 */
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	AckAboveRevision,
	mergeAck,
	needsAck,
} from "@retrospend/domain/envelope/month-ack";
import { describe, expect, it } from "vitest";
import type { Prisma } from "~prisma";
import { acknowledgeMonth } from "./summary.service";

const NOW = new Date("2026-11-12T09:30:00.000Z");
const MONTH = 202610;

async function server(
	stored: number | null,
	revision: number,
	asked: number,
): Promise<{ ackRevision: number; acknowledgedAt: string } | "INVALID"> {
	let written: { ackRevision: number; acknowledgedAt: Date } | null = null;
	const tx = {
		budgetBook: { findFirst: async () => ({ id: "book" }) },
		monthClose: {
			findUnique: async () => ({ id: "c", revision, ackRevision: stored }),
			update: async (a: {
				data: { ackRevision: number; acknowledgedAt: Date };
			}) => {
				written = a.data;
			},
		},
	} as unknown as Prisma.TransactionClient;
	try {
		await acknowledgeMonth(
			tx,
			"user",
			{ month: MONTH, revision: asked } as never,
			NOW,
		);
	} catch (e) {
		if (e instanceof EnvelopeError && e.code === "INVALID") return "INVALID";
		throw e;
	}
	const w = written as { ackRevision: number; acknowledgedAt: Date } | null;
	if (!w) throw new Error("the server wrote nothing");
	return {
		ackRevision: w.ackRevision,
		acknowledgedAt: w.acknowledgedAt.toISOString(),
	};
}

function device(stored: number | null, revision: number, asked: number) {
	try {
		return mergeAck(
			stored === null
				? null
				: { ackRevision: stored, acknowledgedAt: "2026-11-01T00:00:00.000Z" },
			{ revision: asked },
			{ revision },
			NOW.toISOString(),
		);
	} catch (e) {
		if (e instanceof AckAboveRevision) return "INVALID";
		throw e;
	}
}

describe("the acknowledgement rule, server against domain", () => {
	it("agrees on every stored ack, revision asked and close revision", async () => {
		let compared = 0;
		for (const stored of [null, 1, 2, 3])
			for (const revision of [1, 2, 3])
				for (const asked of [1, 2, 3, 4]) {
					// A stored ack above the close's revision cannot happen: skip it.
					if (stored !== null && stored > revision) continue;
					expect(
						device(stored, revision, asked),
						`${stored}/${revision}/${asked}`,
					).toEqual(await server(stored, revision, asked));
					compared++;
				}
		expect(compared).toBeGreaterThan(20);
	});

	it("needs a Done exactly where the server's welcome and Needs you filters do: ack below revision", () => {
		// welcome.service.ts and needs-you/index.ts both read (ackRevision ?? 0) < revision.
		for (const ack of [null, 0, 1, 2, 3])
			for (const revision of [1, 2, 3])
				expect(
					needsAck(ack === null ? null : { ackRevision: ack }, { revision }),
				).toBe((ack ?? 0) < revision);
	});
});
