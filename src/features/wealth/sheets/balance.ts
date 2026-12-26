import {
	balanceParseOptions,
	isLiability,
} from "@retrospend/domain/accounts/places";
import { draftFromMinor, parseMoneyInput } from "@retrospend/domain/parse";
import type { MoneyValue } from "~/components/money/format";
import type { RouterOutputs } from "~/trpc/react";
import type { AssetTypeKey, WealthAccount } from "../types";

/**
 * What a balance field starts from: the saved balance as typed text. An
 * asset keeps its sign (an overdraft opens as "-50.25"); a liability shows
 * what is owed, positive. Zero opens as "0", never as an empty field. No
 * account yet (Add account) starts empty.
 */
export function balanceStartText(
	account: Pick<WealthAccount, "type" | "amount"> | null,
	locale: string,
): string {
	if (!account) return "";
	const { minor, currency } = account.amount;
	const shown = isLiability(account.type) ? Math.abs(minor) : minor;
	return draftFromMinor(shown, locale, currency);
}

/**
 * A balance as typed, in minor units, or null when it cannot be saved: the
 * parser decides what the account type may hold (zero and below for an
 * asset, zero and up for a liability). Empty is zero only when the caller
 * says so (a new account).
 */
export function readBalance(
	text: string,
	locale: string,
	currency: string,
	type: AssetTypeKey,
	emptyIsZero = false,
): number | null {
	const result = parseMoneyInput(
		text,
		locale,
		currency,
		balanceParseOptions(type),
	);
	if (result.ok) return result.minor;
	return emptyIsZero && result.error === "empty" ? 0 : null;
}

/**
 * The field text after the type changes: an asset's minus does not carry
 * over to a liability, which holds what is owed (a leading minus only; the
 * rest is the person's own typing).
 */
export function balanceTextForType(text: string, type: AssetTypeKey): string {
	return isLiability(type) ? text.replace(/^\s*[-−]\s*/, "") : text;
}

/**
 * The balance as it is written: the account's type at save decides the
 * sign. An asset saves exactly as typed. A liability saves what is owed,
 * with the sign the account was stored with when it already was a liability
 * (the forms store debt positive, older data negative), else positive.
 */
export function storedBalance(
	account: Pick<WealthAccount, "type" | "storedSign"> | null,
	type: AssetTypeKey,
	value: MoneyValue,
): MoneyValue {
	if (!isLiability(type)) return value;
	const sign = account && isLiability(account.type) ? account.storedSign : 1;
	return {
		minor: value.minor === 0 ? 0 : Math.abs(value.minor) * sign,
		currency: value.currency,
	};
}

/**
 * What the Undo of Update balance sends: it takes back what the update added to
 * the balance it found, whatever the page showed and whatever was moved since.
 * The rate goes back only with a type the update switched: one somebody typed
 * since is theirs.
 */
export const balanceUndo = ({
	change,
	legId,
	rateSwitch,
	previousRate,
}: RouterOutputs["wealth"]["updateAssetBalance"]) => ({
	accountId: change.accountId,
	legId,
	rateTypeId: rateSwitch?.rateTypeId ?? null,
	...(rateSwitch && { previousRate }),
});
