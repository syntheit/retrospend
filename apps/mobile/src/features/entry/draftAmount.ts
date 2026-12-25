import { parseMoneyInput } from "@retrospend/domain/parse";
import { typedRateToStored } from "@retrospend/domain/rate-format";
import { parseRateText } from "@retrospend/domain/rate-text";

// What every composer draft shares: the exchange rate picked, the amount the
// keypad typed as minor units, and the request a draft becomes.

/**
 * The exchange rate picked for an amount in another currency. The server
 * books the home value from it; the composer only names the choice.
 */
export interface RateChoice {
	/** A type the pair offers (official, blue, MEP...); null is your default. */
	rateType: string | null;
	/** A typed rate instead of a type. */
	custom: boolean;
	/**
	 * The typed rate as shown: the number beside "1 USD =", the one that reads
	 * at least 1 (rateDirection). Weak currencies are stored the other way.
	 */
	customText: string;
	/** The pair reads the other way round than it is stored: customText is inverted on save. */
	customFlipped: boolean;
	/** A saved entry's custom rate as stored (home per unit), what Custom starts from; null otherwise. */
	savedRate: string | null;
	/** The person typed in the field: until then a saved custom rate stays exactly as stored. */
	customEdited: boolean;
}

/** No choice yet: the server books your default type. A new currency starts here. */
export const DEFAULT_RATE: RateChoice = {
	rateType: null,
	custom: false,
	customText: "",
	customFlipped: false,
	savedRate: null,
	customEdited: false,
};

/**
 * The typed rate as the plain decimal the server books, or null while it does
 * not read as a rate above zero. A saved custom rate that was not touched
 * stays the exact stored rate: the field's prefill is only the number it
 * reads as, rounded for the eye, never what is booked.
 */
export function customRateOf(d: RateChoice, locale: string): string | null {
	if (!d.customEdited && d.savedRate)
		return parseRateText(d.savedRate, "en-US");
	return typedRateToStored(d.customText, d.customFlipped, locale);
}

/** A write waiting for the outbox: the v1 collection and the request body. */
export interface PendingWrite {
	entity: "expenses" | "shared-expenses" | "income" | "transfers";
	/** An edit of a saved expense is sent at once, never queued. */
	kind?: "create" | "update";
	body: Record<string, unknown>;
	/** What the toast calls it: the title, or the source. */
	label: string;
	/** Of an edit: the `updatedAt` of the row it was made on. A guard, not a field: `sentBody` adds it. */
	expectedUpdatedAt?: string;
}

/** The request of a write's dry run and of the write itself, so both are refused once the row is a newer one. */
export const sentBody = ({
	body,
	expectedUpdatedAt,
}: PendingWrite): Record<string, unknown> =>
	expectedUpdatedAt ? { ...body, expectedUpdatedAt } : body;

/** The amount in minor units, or null until the keypad text reads as an amount. */
export function amountMinor(
	text: string,
	locale: string,
	currency: string,
): number | null {
	const read = parseMoneyInput(text, locale, currency);
	return read.ok ? read.minor : null;
}

/**
 * The rate part of a write: the typed rate, the picked type, or nothing (the
 * server books your default type). Null while a typed rate does not read as
 * a rate above zero: Save waits for one, and a missing rate is never 1.
 */
export function rateFields(
	d: RateChoice,
	locale: string,
):
	| { customRate: string }
	| { rateType: string }
	| Record<string, never>
	| null {
	if (d.custom) {
		const customRate = customRateOf(d, locale);
		return customRate ? { customRate } : null;
	}
	return d.rateType ? { rateType: d.rateType } : {};
}
