/**
 * What the phone says of an account write or transfer it refuses, read off the
 * errors a real booking throws (the same dry run `DeviceEngine.bookRefusal`
 * makes). Home ARS in Buenos Aires, blue 1,545.
 *
 * - A closed account, a bad figure and a taken id are the device's own
 *   refusals ("refused", "id_taken").
 * - A TransferOnlineError is an InvalidInputError too, but it means "the
 *   server handles this": a move that crosses into a home-currency budget
 *   stays online (null).
 * - A missing rate is unbooked, never a refusal; an account the store does not
 *   hold may be a stale pull: the server decides (null).
 */
import { MissingRateError } from "@retrospend/domain/money";
import { describe, expect, it } from "vitest";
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
import { bookIn, isDeviceRefusal, type WriteOp } from "./book";
import { readOverlaid } from "./pending";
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

	it("a taken id is id_taken, for an account and for a transfer", async () => {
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
		expect(account.reason).toBe("id_taken");
		// The transfer's own id is the taken one: the store holds a leg with it.
		const store = await transferStore("USD");
		const move = create(1, {
			fromAccountId: ARS1,
			toAccountId: USD_OUT,
			fromAmount: "1545000",
		});
		await store.transaction((tx) => bookIn(tx, move, {}, NOW));
		const again = await refusalOf(store, move);
		expect(again.reason).toBe("id_taken");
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

	it("says nothing for no error or a fault", () => {
		expect(wealthRefusalReason(null)).toBeNull();
		expect(wealthRefusalReason(new TypeError("boom"))).toBeNull();
	});
});
