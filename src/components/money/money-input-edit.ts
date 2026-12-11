import {
	formatMoneyDraft,
	groupSeparator,
	type MoneyInputError,
	type MoneyInputResult,
	type ParseOptions,
	parseMoneyInput,
} from "@retrospend/domain/parse";

/**
 * The caret after the draft: if the draft kept the text as typed (a typed
 * group or foreign mark the parser will call ambiguous), the caret stays
 * where it was. Otherwise as many non-group characters sit before it as
 * before the edit, so typing "1234" never jumps the caret past a comma.
 */
export function caretAfterDraft(
	before: string,
	caret: number,
	after: string,
	group: string,
): number {
	if (after === before) return caret;
	let keep = 0;
	for (const ch of before.slice(0, caret)) if (ch !== group) keep++;
	let i = 0;
	for (; i < after.length && keep > 0; i++) if (after[i] !== group) keep--;
	return i;
}

/**
 * The numpad's decimal key types "." on most layouts, which is a group
 * separator in es-AR. It always means the decimal, so it types the
 * locale's decimal separator over the selection instead. A "." from the
 * main keyboard stays as typed, so the parser can call it ambiguous.
 */
export function numpadDecimal(
	e: { code: string; key: string },
	text: string,
	start: number,
	end: number,
	decimal: string,
): { text: string; caret: number } | null {
	if (e.code !== "NumpadDecimal" || e.key === decimal) return null;
	return {
		text: `${text.slice(0, start)}${decimal}${text.slice(end)}`,
		caret: start + decimal.length,
	};
}

/**
 * Errors wait for blur: "12+" is incomplete while typing, not wrong. An
 * empty field is no error unless the field is required (a balance being
 * edited, where empty is not zero).
 */
export function visibleError(
	result: MoneyInputResult,
	touched: boolean,
	required = false,
): MoneyInputError | null {
	if (result.ok || !touched) return null;
	if (result.error === "empty" && !required) return null;
	return result.error;
}

/**
 * One edit: a paste is read as typed first (drafting would regroup "1,23"
 * and hide that it is ambiguous here); anything else is drafted against the
 * previous text so a newly typed foreign mark stays visible.
 */
export function draftEdit(
	raw: string,
	at: number,
	o: {
		previous: string;
		pasted: boolean;
		locale: string;
		currency: string;
		parseOptions?: ParseOptions;
	},
): { text: string; caret: number; result: MoneyInputResult } {
	const asTyped = parseMoneyInput(raw, o.locale, o.currency, o.parseOptions);
	if (o.pasted && !asTyped.ok && asTyped.error === "ambiguous")
		return { text: raw, caret: at, result: asTyped };
	const text = formatMoneyDraft(raw, o.locale, o.currency, o.previous);
	return {
		text,
		caret: caretAfterDraft(raw, at, text, groupSeparator(o.locale)),
		result: parseMoneyInput(text, o.locale, o.currency, o.parseOptions),
	};
}
