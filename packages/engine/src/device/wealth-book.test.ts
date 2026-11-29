/**
 * What the phone says of an account write or transfer it refuses, read off the
 * errors a real booking throws (the same dry run `DeviceEngine.bookRefusal`
 * makes). Home ARS in Buenos Aires, blue 1,545.
 *
 * - A closed account and a bad figure are the device's own refusals.
 * - A taken id (IdTakenError, from every row insert) is NOT a refusal: the
 *   first try may have gone online and been created with its answer lost, so
 *   the retry must go out under the same key (null), never under a new id.
 * - A TransferOnlineError is an InvalidInputError too, but it means "the
 *   server handles this": a move that crosses into a home-currency budget
 *   stays online (null).
 * - A missing rate is unbooked, never a refusal; an account the store does not
 *   hold may be a stale pull: the server decides (null).
 */
import { IdTakenError } from "@retrospend/domain/id-taken";
import { MissingRateError } from "@retrospend/domain/money";
import { describe, expect, it, vi } from "vitest";
import { seededAccountStore } from "../account-conformance";
import { uuid } from "../account-vectors";
import { NotFoundError } from "../errors";
import { BA, rate, seed } from "../expense-create-vectors";
import { InvalidInputError, type Store } from "../port";
import { seededTransferStore } from "../transfer-conformance";
import { TransferOnlineError } from "../transfer-kit";
import {
	ARS_HOME,
	ARS1,
	accounts,
	create,
	USD_OUT,
} from "../transfer-vectors-kit";
import {
	type BookedWrite,
	bookIn,
	isDeviceRefusal,
	type WriteOp,
} from "./book";
import { createDeviceEngine, type DeviceEngine } from "./engine";
import { fakeDeviceApi } from "./fake-api";
import { type PendingEntry, type PendingSource, readOverlaid } from "./pending";
import { wealthRefusalReason } from "./wealth-book";

const NOW = Date.parse("2026-11-10T15:00:00.000Z");
const OPEN = uuid(1);
const CLOSED = uuid(2);

const accountStore = () =>
	seededAccountStore({
		name: "kit",
		seed: seed("ARS", BA, [
			rate("ARS", "blue", "1545", "2026-11-01T00:00:00Z"),
		]),
		accounts: [
			{
				id: OPEN,
				name: "Wise",
				type: "CASH",
				currency: "USD",
				balance: "1000",
				exchangeRate: "1",
				exchangeRateType: "blue",
			},
			{
				id: CLOSED,
				name: "Old",
				type: "CASH",
				currency: "USD",
				balance: "0",
				exchangeRate: "1",
				exchangeRateType: "blue",
				closedAt: new Date("2026-10-20T00:00:00Z"),
			},
		],
		steps: [],
	});

const transferStore = (budgetCurrency: string) =>
	seededTransferStore({
		name: "kit",
		seed: ARS_HOME,
		accounts: [accounts.ars1, accounts.usdOut],
		budget: { currency: budgetCurrency },
		steps: [],
	});

/** The refusal as `bookRefusal` reads it: what a booking over the overlay throws, if it is the domain's answer. */
async function refusalOf(store: Store, op: WriteOp) {
	const error = await readOverlaid(store, [], 0, (tx) =>
		bookIn(tx, op, {}, NOW),
	).then(
		() => null,
		(e: unknown) => (isDeviceRefusal(e) ? (e as Error) : null),
	);
	return { error, reason: wealthRefusalReason(error) };
}

describe("wealthRefusalReason over what a booking throws", () => {
	it("a closed account's balance update is refused", async () => {
		const { error, reason } = await refusalOf(await accountStore(), {
			kind: "accountBalance",
			body: {
				id: CLOSED,
				balance: "50",
				legId: uuid(10),
				rateTypeId: uuid(11),
			},
		});
		expect(error).toBeInstanceOf(InvalidInputError);
		expect(reason).toBe("refused");
	});

	it("a taken id is the server's to replay, null, for an account, a leg and a transfer", async () => {
		const account = await refusalOf(await accountStore(), {
			kind: "accountCreate",
			body: {
				id: OPEN,
				name: "Again",
				type: "CASH",
				currency: "USD",
				balance: "5",
				rateType: "blue",
				isLiquid: true,
			},
		});
		expect(account.error).toBeInstanceOf(IdTakenError);
		expect(account.reason).toBeNull();
		// A Not logged leg id the store already holds.
		const store = await accountStore();
		const balance: WriteOp = {
			kind: "accountBalance",
			body: {
				id: OPEN,
				balance: "1200",
				legId: uuid(10),
				rateTypeId: uuid(11),
			},
		};
		await store.transaction((tx) => bookIn(tx, balance, {}, NOW));
		// A later change of the balance reusing the same leg id.
		const leg = await refusalOf(store, {
			...balance,
			body: { ...balance.body, balance: "1300" },
		} as WriteOp);
		expect(leg.error).toBeInstanceOf(IdTakenError);
		expect(leg.reason).toBeNull();
		// The transfer's own id, held by an earlier booking.
		const moves = await transferStore("USD");
		const move = create(1, {
			fromAccountId: ARS1,
			toAccountId: USD_OUT,
			fromAmount: "1545000",
		});
		await moves.transaction((tx) => bookIn(tx, move, {}, NOW));
		const again = await refusalOf(moves, move);
		expect(again.error).toBeInstanceOf(IdTakenError);
		expect(again.reason).toBeNull();
	});

	it("a move the budget gate sends to the server is null, though it is an InvalidInputError", async () => {
		// ARS 1,545,000 leaves a budget account into one outside it, in a book in the home currency.
		const { error, reason } = await refusalOf(
			await transferStore("ARS"),
			create(1, {
				fromAccountId: ARS1,
				toAccountId: USD_OUT,
				fromAmount: "1545000",
			}),
		);
		expect(error).toBeInstanceOf(TransferOnlineError);
		expect(error).toBeInstanceOf(InvalidInputError);
		expect(reason).toBeNull();
	});

	it("a rate nobody has is unbooked, not refused", async () => {
		const { error, reason } = await refusalOf(await accountStore(), {
			kind: "accountCreate",
			body: {
				id: uuid(9),
				name: "Nubank",
				type: "CASH",
				currency: "BRL",
				balance: "5",
				isLiquid: true,
			},
		});
		expect(error).toBeNull();
		expect(reason).toBeNull();
		expect(wealthRefusalReason(new MissingRateError("BRL"))).toBeNull();
	});

	it("an account the store does not hold is the server's to decide", async () => {
		const { error, reason } = await refusalOf(await accountStore(), {
			kind: "accountClose",
			body: { id: uuid(7) },
		});
		expect(error).toBeInstanceOf(NotFoundError);
		expect(reason).toBeNull();
	});

	it("says nothing for a taken id, no error or a fault", () => {
		expect(wealthRefusalReason(new IdTakenError())).toBeNull();
		expect(wealthRefusalReason(null)).toBeNull();
		expect(wealthRefusalReason(new TypeError("boom"))).toBeNull();
	});
});

describe("DeviceEngine.bookRefusal for wealth ops", () => {
	class Pending implements PendingSource {
		list: PendingEntry[] = [];
		failing = false;
		entries = () => {
			if (this.failing) throw new Error("unreadable");
			return this.list;
		};
		retire() {}
		takeLeft = () => [];
	}
	const rates = {
		asOf: "2026-11-01T09:00:00.000Z",
		rates: [
			{
				id: "r1",
				currency: "ARS",
				type: "blue",
				date: "2026-11-01T00:00:00.000Z",
				unitsPerUsd: "1545",
			},
		],
	};
	const newEngine = () => {
		const pending = new Pending();
		const { api } = fakeDeviceApi({ rates });
		const engine: DeviceEngine = createDeviceEngine(api, "u1", () => NOW, {
			pending,
			warn: vi.fn(),
		});
		return { engine, pending };
	};
	const reasonOf = async (engine: DeviceEngine, op: WriteOp) =>
		wealthRefusalReason(await engine.bookRefusal(op));
	const created = (id: string, balance = "5"): WriteOp => ({
		kind: "accountCreate",
		body: {
			id,
			name: "Cash",
			type: "CASH",
			currency: "ARS",
			balance,
			rateType: "blue",
			isLiquid: true,
		},
	});

	it("is null before the engine is ready, whatever the write", async () => {
		const { engine } = newEngine();
		expect(await reasonOf(engine, created(uuid(9), "1.234"))).toBeNull();
	});

	it("says a figure the domain refuses, and nothing for a write it books", async () => {
		const { engine } = newEngine();
		await engine.pull();
		// ARS 1.234 is not a count of cents.
		expect(await reasonOf(engine, created(uuid(9), "1.234"))).toBe("refused");
		expect(await reasonOf(engine, created(uuid(9)))).toBeNull();
	});

	it("is null for an account the pull did not bring (a stale pull is the server's)", async () => {
		const { engine } = newEngine();
		await engine.pull();
		const error = await engine.bookRefusal({
			kind: "accountClose",
			body: { id: uuid(7) },
		});
		expect(error).toBeInstanceOf(NotFoundError);
		expect(wealthRefusalReason(error)).toBeNull();
	});

	it("is null for an id the phone's own unsent create holds: the retry goes out under the same key", async () => {
		const { engine, pending } = newEngine();
		await engine.pull();
		const op = created(uuid(9));
		const booked = await engine.book(op);
		expect(booked).not.toBeNull();
		pending.list = [
			{
				clientId: "c1",
				entity: "accounts",
				targetId: uuid(9),
				payload: {},
				bookedAt: NOW,
				changes: (booked as BookedWrite).changes,
				changed: (booked as BookedWrite).changed,
				parked: false,
			},
		];
		const error = await engine.bookRefusal(op);
		expect(error).toBeInstanceOf(IdTakenError);
		expect(wealthRefusalReason(error)).toBeNull();
	});

	it("is null when the read fails", async () => {
		const { engine, pending } = newEngine();
		await engine.pull();
		pending.failing = true;
		expect(await reasonOf(engine, created(uuid(9), "1.234"))).toBeNull();
	});
});
