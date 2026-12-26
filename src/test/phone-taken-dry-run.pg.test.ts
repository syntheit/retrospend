/**
 * The phone's money sheets against the real server, after a first save of 500
 * that got no answer landed late: what the dry run of the corrected amount
 * says. The phone's fake server (apps/mobile/test/keyedServer.ts) answers from
 * the same table, takenDryRun.json, so its tests cannot pass on an answer the
 * server does not give. By the write's route; null where the dry run is
 * answered (the body has no id, or nobody looks at it). ARS book.
 */
import { randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mobileFrom } from "~/server/api/v1/budget/__tests__/fixtures";
import {
	arsWorld,
	installRates,
	THIS,
	type World,
} from "~/server/api/v1/budget/__tests__/movement-characterization-fixture";
import { openAccount } from "~/server/services/accounts/test-fixtures";
import server from "../../packages/api-contract/test/takenDryRun.json";
import { remote } from "./device-server/phone-kit";
import { adminDb } from "./pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

type Route = keyof typeof server.sameSheet;
interface Refusal {
	status: number;
	code: string;
	reason?: string;
}

let w: World;
let api: RetrospendClient;
let card: string;

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
	w = await arsWorld();
	api = await phoneOf(w);
	card = await openAccount(w.userId, "Card", "LIABILITY_LOAN", "ARS", 90_000);
});
const phoneOf = async (world: World) => {
	const headers = await mobileFrom("198.51.100.240")(world.userId);
	return remote(() => headers);
};
afterAll(() => {
	vi.useRealTimers();
});

/** Somebody without an account who owes the person `amount`. */
async function owing(amount: string) {
	const { id } = await adminDb.shadowProfile.create({
		data: { name: "Ana", createdById: w.userId },
	});
	const me = { participantType: "user", participantId: w.userId } as const;
	const ana = { participantType: "shadow", participantId: id } as const;
	await adminDb.sharedTransaction.create({
		data: {
			description: "Asado",
			amount,
			currency: "ARS",
			date: new Date("2026-11-10"),
			paidByType: "user",
			paidById: w.userId,
			createdByType: "user",
			createdById: w.userId,
			splitParticipants: {
				create: [
					{ ...ana, shareAmount: amount, verificationStatus: "ACCEPTED" },
					{ ...me, shareAmount: "0", verificationStatus: "ACCEPTED" },
				],
			},
		},
	});
	return { type: "shadow" as const, id };
}

const answered = (dry: Promise<unknown>): Promise<Refusal | null> =>
	dry.then(
		() => null,
		(error: { status: number; code: string; data?: { reason?: string } }) => ({
			status: error.status,
			code: error.code,
			...(error.data?.reason ? { reason: error.data.reason } : {}),
		}),
	);

interface Sheet {
	write: (amount: string, key: string) => Promise<unknown>;
	dry: (amount: string) => Promise<unknown>;
}
const under = (idempotencyKey: string) => ({ context: { idempotencyKey } });

/** One opening of each sheet: the ids stay, the amount changes. The bodies are the phone's. */
const OPENINGS: Record<Route, () => Sheet | Promise<Sheet>> = {
	"budget.assign": () => {
		const [batchId, id] = [randomUUID(), randomUUID()];
		const envelopeId = w.ids.Dining as string;
		const body = (amount: string) => ({
			batchId,
			month: THIS,
			mode: "add" as const,
			items: [{ id, envelopeId, amount }],
		});
		return {
			write: (amount, key) => api.budget.assign(body(amount), under(key)),
			dry: (amount) => api.budget.previewAssign(body(amount)),
		};
	},
	"budget.move": async () => {
		await api.budget.assign({
			batchId: randomUUID(),
			month: THIS,
			mode: "add",
			items: [
				{
					id: randomUUID(),
					envelopeId: w.ids.Rent as string,
					amount: "20000",
				},
			],
		});
		const id = randomUUID();
		const body = (amount: string) => ({
			id,
			month: THIS,
			from: w.ids.Rent as string,
			to: w.ids.Dining as string,
			amount,
			kind: "MOVE" as const,
		});
		return {
			write: (amount, key) => api.budget.move(body(amount), under(key)),
			dry: (amount) => api.budget.previewMove(body(amount)),
		};
	},
	"budget.cover": () => {
		const id = randomUUID();
		const envelopeId = w.ids.Dining as string;
		const body = (amount: string) => ({
			id,
			month: THIS,
			envelopeId,
			from: null,
			amount,
		});
		return {
			write: (amount, key) => api.budget.cover(body(amount), under(key)),
			dry: (amount) => api.budget.previewCover(body(amount)),
		};
	},
	"budget.forgive": async () => {
		const id = randomUUID();
		const participant = await owing("20000");
		const body = (amount: string) => ({
			id,
			participant,
			currency: "ARS",
			amount,
			envelopeId: null,
		});
		return {
			write: (amount, key) => api.budget.forgive(body(amount), under(key)),
			dry: (amount) => api.budget.previewForgive(body(amount)),
		};
	},
	"budget.setLimit": async () => {
		const limits = await arsWorld();
		await adminDb.budgetBook.update({
			where: { id: limits.bookId },
			data: { style: "LIMITS", fundingSource: "TARGETS" },
		});
		const api = await phoneOf(limits);
		const id = randomUUID();
		const envelopeId = limits.ids.Dining as string;
		const body = (amount: string) => ({
			id,
			envelopeId,
			amount,
			scope: "FROM_NOW_ON" as const,
		});
		return {
			write: (amount, key) => api.budget.setLimit(body(amount), under(key)),
			dry: (amount) => api.budget.previewSetLimit(body(amount)),
		};
	},
	"budget.recordDebtPayment": () => {
		const id = randomUUID();
		const body = (principal: string) => ({
			id,
			liabilityId: card,
			fromAccountId: null,
			envelopeId: null,
			principal,
			interest: "0",
		});
		return {
			write: (amount, key) =>
				api.budget.recordDebtPayment(body(amount), under(key)),
			dry: (amount) => api.budget.previewRecordDebtPayment(body(amount)),
		};
	},
	"income.moveIn": async () => {
		const id = randomUUID();
		// In dollars: an account in the home currency is in the budget already.
		const wise = await openAccount(w.userId, "Wise", "CASH", "USD", 90_000);
		const body = (units: string) => ({
			id,
			accountId: wise,
			units,
			putIn: null,
		});
		return {
			write: (amount, key) => api.income.moveIn(body(amount), under(key)),
			dry: (amount) => api.income.previewMoveIn(body(amount)),
		};
	},
	"transfers.create": async () => {
		const id = randomUUID();
		const [fromAccountId, toAccountId] = [
			await openAccount(w.userId, "Bank", "CASH", "ARS", 90_000),
			await openAccount(w.userId, "Cash", "CASH", "ARS", 1),
		];
		const body = (fromAmount: string) => ({
			id,
			fromAccountId,
			toAccountId,
			fromAmount,
		});
		return {
			write: (amount, key) => api.transfers.create(body(amount), under(key)),
			dry: (amount) => api.transfers.previewCreate(body(amount)),
		};
	},
	"recurring.create": () => {
		const body = (amount: string) => ({
			name: "Rent",
			amount,
			currency: "ARS",
			frequency: "MONTHLY" as const,
			nextDueDate: "2026-12-01",
			anchorDay: 1,
			autoPay: false,
		});
		return {
			write: (amount, key) => api.recurring.create(body(amount), under(key)),
			dry: (amount) => api.recurring.previewCreate(body(amount)),
		};
	},
	"accounts.updateBalance": async () => {
		const id = await openAccount(w.userId, "Drawer", "CASH", "ARS", 100);
		return {
			write: (balance, key) =>
				api.accounts.updateBalance({ id, balance }, under(key)),
			dry: (balance) => api.accounts.previewUpdateBalance({ id, balance }),
		};
	},
	"payments.record": async () => payment(await owing("20000")),
};

function payment(person: Awaited<ReturnType<typeof owing>>): Sheet {
	const id = randomUUID();
	const body = (amount: string) => ({
		id,
		person,
		direction: "incoming" as const,
		currency: "ARS",
		amount,
	});
	return {
		write: (amount, key) => api.payments.record(body(amount), under(key)),
		dry: (amount) => api.payments.previewRecord(body(amount)),
	};
}

describe("the dry run of a corrected amount, once the first one is stored", () => {
	it.each(Object.entries(server.sameSheet))("%s", async (route, refusal) => {
		const sheet = await OPENINGS[route as Route]();
		// It would have been answered before.
		expect(await answered(sheet.dry("5000"))).toBeNull();
		const key = randomUUID();
		await sheet.write("500", key);
		expect(await answered(sheet.dry("5000"))).toEqual(refusal);
		// The write itself is refused by its key, whatever its dry run said.
		expect(await answered(sheet.write("5000", key))).toEqual({
			status: 422,
			code: "idempotency_key_reused",
		});
	});

	it("a payment over what is left, or with nothing left, never hears of its id", async () => {
		const some = payment(await owing("1000"));
		await some.write("600", randomUUID());
		expect(await answered(some.dry("600"))).toEqual(server.overTheDebt);
		expect(await answered(some.dry("700"))).toEqual(server.overTheDebt);
		const all = payment(await owing("1000"));
		await all.write("1000", randomUUID());
		expect(await answered(all.dry("1000"))).toEqual(server.nothingOwed);
	});
});
