import type {
	createAccountSchema,
	updateAccountSchema,
} from "@retrospend/api-contract";
import { typedFieldsRefusal } from "@retrospend/domain/accounts/refusals";
import { dec } from "@retrospend/domain/envelope/units";
import { TRPCError } from "@trpc/server";
import type * as z from "zod";
import {
	restoreAccount,
	snapshotAccount,
} from "~/server/services/accounts/delete-snapshot";
import { exactRate } from "~/server/services/accounts/exact-rate";
import {
	type AccountEdit,
	type AccountFields,
	closeAccountIn,
	createAccountIn,
	deleteAccountIn,
	editAccountIn,
	reopenAccountIn,
} from "~/server/services/accounts/manage";
import { isPictureOf } from "~/server/services/accounts/picture";
import {
	putUndoStash,
	takeUndoStash,
} from "~/server/services/entry/undo-stash";
import type { MoneyMutation } from "~/server/services/preview/types";
import { exactAmount } from "../amounts";
import { type AccountItem, accountItemIn } from "./items";

/**
 * The account writes that had no mutation of their own (create, edit, close,
 * reopen, delete) as MoneyMutations over the same in-transaction functions
 * the web calls (accounts/manage.ts), so each previews as a dry run.
 */

/** Accounts move net worth, their own balance and (on delete) the whole history. */
const FIGURES = [
	"netWorth",
	"accounts.balance",
	"netWorthChange.opened",
	"netWorthChange.closed",
	"netWorthChange.revaluation",
];

type CreateBody = z.infer<typeof createAccountSchema>;
type UpdateBody = z.infer<typeof updateAccountSchema>;
type Fields = Omit<CreateBody, "id">;

/** The service's fields from the contract's text ones. Nothing is rounded: too many decimals is a 400. */
export function toAccountFields(input: Fields): AccountFields {
	const { currency } = input;
	// The one owner of what a typed number may be and in which order it is checked.
	const refusal = typedFieldsRefusal(input);
	if (refusal !== null)
		throw new TRPCError({ code: "BAD_REQUEST", message: refusal });
	return {
		name: input.name,
		type: input.type,
		currency,
		balance: exactAmount(input.balance, currency, "balance"),
		exchangeRate: input.exchangeRate
			? exactRate(input.exchangeRate, "exchangeRate")
			: undefined,
		exchangeRateType: input.rateType ?? undefined,
		isLiquid: input.isLiquid,
		interestRate: input.interestRate
			? exactRate(input.interestRate, "interestRate")
			: null,
		minimumPayment: input.minimumPayment
			? exactAmount(input.minimumPayment, currency, "minimumPayment")
			: null,
		dueDate: input.dueDay ?? null,
		inBudget: input.inBudget ?? null,
	};
}

/** The same for an edit, which may leave out the name and the balance. */
function toAccountEdit(input: Omit<UpdateBody, "id">): AccountEdit {
	const { name, balance } = input;
	const fields = toAccountFields({
		...input,
		name: name ?? "",
		balance: balance ?? "0",
	});
	return {
		...fields,
		name,
		balance: balance === undefined ? undefined : fields.balance,
	};
}

/** The fields an account has now, as a body that puts them back. */
function fieldsOf(row: {
	name: string;
	type: Fields["type"];
	currency: string;
	balance: { toString(): string };
	exchangeRate: { toString(): string } | null;
	exchangeRateType: string | null;
	isLiquid: boolean;
	interestRate: { toString(): string } | null;
	minimumPayment: { toString(): string } | null;
	dueDate: number | null;
	inBudget: boolean | null;
}): Fields {
	return {
		name: row.name,
		type: row.type,
		currency: row.currency,
		balance: dec(row.balance.toString()).toString(),
		rateType: row.exchangeRateType,
		// Only the custom rate type keeps the rate as typed; the others read the table.
		exchangeRate:
			row.exchangeRateType === "custom" && row.exchangeRate
				? dec(row.exchangeRate.toString()).toString()
				: null,
		isLiquid: row.isLiquid,
		interestRate: row.interestRate
			? dec(row.interestRate.toString()).toString()
			: null,
		minimumPayment: row.minimumPayment
			? dec(row.minimumPayment.toString()).toString()
			: null,
		dueDay: row.dueDate,
		inBudget: row.inBudget,
	};
}

export const createAccountMutation: MoneyMutation<
	CreateBody & { timeZone: string },
	AccountItem
> = {
	id: "account.create",
	touches: FIGURES,
	run: async (tx, { id, timeZone, ...fields }, actor) => {
		const row = await createAccountIn(
			tx,
			actor.userId,
			{ ...toAccountFields(fields), id },
			timeZone,
		);
		return {
			value: await accountItemIn(tx, actor.userId, row.id),
			undo: { kind: "revert", mutation: "account.delete", rows: [] },
		};
	},
};

export type UpdateResult = {
	item: AccountItem;
	previous: UpdateBody | null;
	/** Which of the client ids the write used (a row is written under its id only when it is written). */
	used: { legId: string | null; rateTypeId: string | null };
};

export const updateAccountMutation: MoneyMutation<
	UpdateBody & { timeZone: string },
	UpdateResult
> = {
	id: "account.update",
	touches: FIGURES,
	scope: (input) => ({ accountId: input.id }),
	run: async (tx, { id, timeZone, legId, rateTypeId, ...fields }, actor) => {
		const before = await tx.assetAccount.findFirst({
			where: { id, userId: actor.userId },
		});
		await editAccountIn(tx, actor.userId, id, toAccountEdit(fields), timeZone, {
			legId,
			rateTypeId,
		});
		// A balance the edit left alone, its undo leaves alone. An old one with more
		// digits than a number holds cannot be put back exactly.
		const previous = before
			? {
					id,
					...fieldsOf(before),
					...(fields.balance === undefined && { balance: undefined }),
				}
			: null;
		const restorable =
			previous !== null &&
			(() => {
				try {
					toAccountEdit(previous);
					return true;
				} catch {
					return false;
				}
			})();
		const used = {
			legId:
				legId &&
				(await tx.accountLeg.findFirst({
					where: { id: legId, accountId: id },
					select: { id: true },
				}))
					? legId
					: null,
			rateTypeId:
				rateTypeId &&
				(await tx.assetRateType.findFirst({
					where: { id: rateTypeId, accountId: id },
					select: { id: true },
				}))
					? rateTypeId
					: null,
		};
		return {
			value: {
				item: await accountItemIn(tx, actor.userId, id),
				previous: restorable ? previous : null,
				used,
			},
			undo: { kind: "revert", mutation: "account.update", rows: [] },
		};
	},
};

type IdBody = { id: string };
/** Close and reopen name the version the caller read (guardedAccount checks it). */
export type StateBody = IdBody & { expectedVersion?: number };

function stateChange(
	id: string,
	run: typeof closeAccountIn,
	undo: string,
): MoneyMutation<StateBody, AccountItem> {
	return {
		id,
		touches: FIGURES,
		scope: (input) => ({ accountId: input.id }),
		run: async (tx, input, actor) => {
			await run(tx, actor.userId, input.id);
			return {
				value: await accountItemIn(tx, actor.userId, input.id),
				undo: { kind: "revert", mutation: undo, rows: [] },
			};
		},
	};
}

export const closeAccountMutation = stateChange(
	"account.close",
	closeAccountIn,
	"account.reopen",
);
export const reopenAccountMutation = stateChange(
	"account.reopen",
	reopenAccountIn,
	"account.close",
);

const DELETE_FIGURES = [
	...FIGURES,
	"netWorthChange.income",
	"netWorthChange.spending",
];

/**
 * The account and its whole history go; the undo puts them back. The rows
 * stay on the server in the caller's own expiring stash (entry/undo-stash.ts),
 * written in this transaction, so the token stays small and a lost answer can
 * be replayed.
 */
export const deleteAccountMutation: MoneyMutation<
	IdBody,
	{ id: string; stash: string }
> = {
	id: "account.delete",
	touches: DELETE_FIGURES,
	scope: (input) => ({ accountId: input.id }),
	run: async (tx, input, actor) => {
		const snapshot = await snapshotAccount(tx, actor.userId, input.id);
		await deleteAccountIn(tx, actor.userId, input.id);
		// The uploaded picture stays while the undo can bring the account back.
		const { iconKind, iconValue } = snapshot.account;
		const stash = await putUndoStash(
			tx,
			actor.userId,
			snapshot,
			iconKind === "IMAGE" &&
				typeof iconValue === "string" &&
				isPictureOf(input.id, iconValue)
				? { files: [iconValue] }
				: {},
		);
		return {
			value: { id: input.id, stash },
			undo: { kind: "revert", mutation: "account.undelete", rows: [] },
		};
	},
};

/**
 * The undo of a new account: it goes while nothing was written against it, so
 * there is no history to keep and no stash to write.
 */
export const removeNewAccountMutation: MoneyMutation<IdBody, { id: string }> = {
	id: "account.delete",
	touches: DELETE_FIGURES,
	scope: (input) => ({ accountId: input.id }),
	run: async (tx, input, actor) => {
		await deleteAccountIn(tx, actor.userId, input.id);
		return {
			value: { id: input.id },
			undo: { kind: "revert", mutation: "account.create", rows: [] },
		};
	},
};

/** The undo of the delete: the account with its history, as stored. */
export const undeleteAccountMutation: MoneyMutation<
	{ stash: string },
	AccountItem
> = {
	id: "account.undelete",
	touches: DELETE_FIGURES,
	run: async (tx, input, actor) => {
		const snapshot = await takeUndoStash<Parameters<typeof restoreAccount>[2]>(
			tx,
			actor.userId,
			input.stash,
		);
		const id = await restoreAccount(tx, actor.userId, snapshot);
		return {
			value: await accountItemIn(tx, actor.userId, id),
			undo: { kind: "revert", mutation: "account.delete", rows: [] },
		};
	},
};
