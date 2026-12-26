/**
 * What is said of a payment whose notification fails: it is stored, so it is
 * recorded, or confirmed, and never "failed" (a retry would find the debt gone).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
	fails: async () => {
		throw new Error("row failed for Ana");
	},
	stored: {
		value: { recorded: true, paymentId: "p1", status: "FINALIZED" },
	},
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/services/preview", () => ({
	forUser: () => ({ apply: async () => m.stored }),
}));
vi.mock("./confirm.mutation", () => ({
	paymentCounterparty: async () => ({}),
	confirmPayment: {},
	unconfirmPayment: {},
}));
vi.mock("./record.mutation", () => ({ recordPayment: {} }));
vi.mock("~/server/services/shared-expenses/settlement.service", () => ({
	SettlementService: class {
		notifyPaymentRecorded = m.fails;
		notifyConfirmed = m.fails;
	},
}));

import { applyConfirm, applyPayment } from "./procedures";

const rows = [{ id: "s1", isOffset: false }];
const db = { settlement: { findMany: async () => rows } } as never;
let log: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	log = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => log.mockRestore());

it.each([
	["a payment", () => applyPayment(db, "u", {} as never)],
	["a claim", () => applyPayment(db, "u", { matchClaimId: "c" } as never)],
	["a confirm", () => applyConfirm(db, "u", { paymentId: "p1" })],
])("%s that is stored is answered as stored", async (_what, write) => {
	await expect(write()).resolves.toBe(m.stored);
	expect(log).toHaveBeenCalledOnce();
	expect(String(log.mock.calls[0])).not.toContain("Ana");
});
