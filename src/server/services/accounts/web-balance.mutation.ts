/**
 * Update balance and its Undo as the web calls them. The Undo runs only while
 * the account is as the update left it, by the stamp the undo tokens of API v1
 * carry (api-v1/guard.ts): a transfer, another count, also one that agreed, or
 * a new rate refuses it. The answer holds what the Undo sends.
 */
import { guardedUndo, readStamp } from "../api-v1/guard";
import type { MoneyMutation } from "../preview/types";
import {
	accountChanged,
	type ExpectedAccountState,
	requireAccountState,
} from "./expected-state";
import {
	type BalanceUpdate,
	type RevertBalanceUpdateInput,
	revertBalanceUpdate,
	type UpdateBalanceInput,
	updateBalance,
} from "./update-balance.mutation";

type WebUndo = RevertBalanceUpdateInput & { readonly stamp: string };

const guardOf = (id: string) => ({ table: "account", id }) as const;

export const updateBalanceOnWeb: MoneyMutation<
	UpdateBalanceInput & ExpectedAccountState,
	BalanceUpdate & { readonly undo: WebUndo }
> = {
	...updateBalance,
	run: async (tx, input, actor) => {
		await requireAccountState(
			tx,
			actor.userId,
			input.accountId,
			input,
			accountChanged,
		);
		const { value, undo } = await updateBalance.run(tx, input, actor);
		const { accountId } = value.change;
		return {
			undo,
			value: {
				...value,
				undo: {
					accountId,
					legId: value.legId,
					rateTypeId: value.rateSwitch?.rateTypeId ?? null,
					previousRate: value.previousRate,
					stamp: await readStamp(tx, actor.userId, guardOf(accountId)),
				},
			},
		};
	},
};

export const undoBalanceOnWeb: MoneyMutation<
	WebUndo,
	{ readonly accountId: string; readonly balance: string }
> = {
	...revertBalanceUpdate,
	run: (tx, { stamp, ...input }, actor) =>
		guardedUndo(revertBalanceUpdate, guardOf(input.accountId), stamp).run(
			tx,
			input,
			actor,
		),
};
